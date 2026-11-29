import { connect, type Socket } from 'node:net'
import { CloseStream, MessageKind, OpenStream, StreamCloseReason, StreamOpened, TunnelFrames, TunnelHello, TunnelReady, type TunnelFrame } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { WebSocket } from 'ws'
import type { HostChannel } from '../channel/host-channel.js'

/** Where a stream for a hive name is connected: the address and port of that hive cluster ingress (undefined: no such name). */
export interface IStreamTargets
{
    TargetOf(name: string): Promise<{ Host: string, Port: number } | undefined>
}

/** One stream: its connection to a hive ingress. */
class SessionStream
{
    public RemoteClosed = false
    /** The connection to the ingress was made (a stream that never connected is refused, not done). */
    public Connected = false
    /** Its ingress could not keep up: the stream is reset. */
    public Overflowed = false

    public constructor(public readonly Socket: Socket)
    {
    }
}

export interface TunnelSessionOptions
{
    Url: string
    Channel: HostChannel
    /** The SNI names this session announces (every placed hive two names). */
    Names: readonly string[]
    Targets: IStreamTargets
    AgentVersion: string
    /** How a stream reaches its target (tests); default a TCP connection. */
    Connect?: (host: string, port: number) => Socket
    /** The tunnel is dropped when the edge has sent nothing (its ping included) for this long (default 90 s). */
    WatchdogMs?: number
    /** Bytes written for one stream that its ingress has not taken; more resets that stream (default 4 MiB). */
    StreamBufferBytes?: number
    /** A replaced session closes after this long even with streams left (default 10 minutes). */
    DrainDeadlineMs?: number
}

/**
 * One WebSocket of the host's tunnel (C5.2): opened by this agent, first message the signed `TunnelHello` naming every
 * placed hive's two names, answered `ready`; then each client of those names arrives as a stream, connected to that hive's
 * cluster ingress with the client's TLS passed on untouched. Binary frames `[u32 big-endian stream id][payload of at most
 * 64 KiB]`; a side stops reading while the other cannot keep up (1 MiB buffered); at most 64 streams. A session replaced by a
 * newer one (the placements changed) is drained: it keeps the streams it has and closes once they end.
 */
export class TunnelSession
{
    public static readonly MaxStreams = 64
    public static readonly FrameBytes = 64 * 1024
    public static readonly BufferLimitBytes = 1024 * 1024
    public static readonly ReadyTimeoutMs = 10_000
    public static readonly DefaultWatchdogMs = 90_000
    public static readonly DefaultStreamBufferBytes = 4 * 1024 * 1024
    public static readonly DefaultDrainDeadlineMs = 10 * 60_000
    private static readonly PingEvent = 'ping'
    private static readonly IdBytes = 4
    private static readonly MessageEvent = 'message'
    private static readonly OpenEvent = 'open'
    private static readonly CloseEvent = 'close'
    private static readonly ErrorEvent = 'error'
    private static readonly DataEvent = 'data'
    private static readonly EndEvent = 'end'
    private static readonly ConnectEvent = 'connect'

    private ws: WebSocket | undefined
    private ready = false
    private closed = false
    private draining = false
    private drainTimer: NodeJS.Timeout | undefined
    private readonly streams = new Map<number, SessionStream>()
    private readonly paused = new Set<Socket>()
    private readonly closeHandlers: Array<() => void> = []

    public constructor(private readonly options: TunnelSessionOptions)
    {
    }

    public get Names(): readonly string[]
    {
        return this.options.Names
    }

    public get Closed(): boolean
    {
        return this.closed
    }

    public get StreamCount(): number
    {
        return this.streams.size
    }

    public OnClosed(handler: () => void): void
    {
        this.closeHandlers.push(handler)
    }

    /** Connects, sends the hello and resolves once the edge answered `ready`; rejects when it did not (or the socket failed). */
    public Open(): Promise<void>
    {
        const S = TunnelSession
        const o = this.options
        return new Promise((resolve, reject) =>
        {
            const ws = new WebSocket(o.Url, { maxPayload: S.FrameBytes + S.IdBytes, handshakeTimeout: S.ReadyTimeoutMs })
            this.ws = ws
            let timer: NodeJS.Timeout | undefined
            let watchdog: NodeJS.Timeout | undefined
            // A half-open connection never errors: the edge pings every 30 s, so silence for 90 s means the tunnel is gone.
            const watch = (): void =>
            {
                clearTimeout(watchdog)
                watchdog = setTimeout(() => ws.terminate(), o.WatchdogMs ?? S.DefaultWatchdogMs)
            }
            ws.on(S.ErrorEvent, error => reject(error))
            ws.on(S.PingEvent, watch)
            ws.on(S.OpenEvent, () =>
            {
                watch()
                ws.send(o.Channel.Sign(MessageKind.TunnelHello, TunnelHello.Create(o.Names, o.AgentVersion)).Encode())
                timer = setTimeout(() => ws.terminate(), S.ReadyTimeoutMs)
            })
            ws.on(S.CloseEvent, () =>
            {
                clearTimeout(timer)
                clearTimeout(watchdog)
                this.Lose()
                reject(new TunnelNotReadyError())
            })
            ws.on(S.MessageEvent, (data: Buffer, isBinary: boolean) =>
            {
                watch()
                if (isBinary)
                {
                    this.OnData(data)
                    return
                }
                let frame: TunnelFrame
                try
                {
                    frame = TunnelFrames.Decode(data.toString())
                }
                catch
                {
                    ws.terminate()
                    return
                }
                if (frame instanceof TunnelReady)
                {
                    clearTimeout(timer)
                    if (!this.ready)
                    {
                        this.ready = true
                        resolve()
                    }
                }
                else if (frame instanceof OpenStream && this.ready)
                {
                    void this.OnOpen(frame)
                }
                else if (frame instanceof CloseStream)
                {
                    const stream = this.streams.get(frame.StreamId)
                    if (stream !== undefined)
                    {
                        stream.RemoteClosed = true
                        stream.Socket.destroy()
                    }
                }
                else
                {
                    ws.terminate()
                }
            })
        })
    }

    /**
     * No new work is expected: the session answers a stream the edge still opens with `refused`, and closes as soon as its
     * last stream ends (at once when it has none), or after the drain deadline whatever is left.
     */
    public Drain(): void
    {
        this.draining = true
        if (!this.closed && this.streams.size > 0)
        {
            this.drainTimer = setTimeout(() => this.Close(), this.options.DrainDeadlineMs ?? TunnelSession.DefaultDrainDeadlineMs)
            this.drainTimer.unref()
        }
        this.CloseIfIdle()
    }

    /** Closes the socket and every stream now. */
    public Close(): void
    {
        this.ws?.terminate()
        this.Lose()
    }

    private async OnOpen(frame: OpenStream): Promise<void>
    {
        const S = TunnelSession
        const ws = this.ws as WebSocket
        if (this.draining)
        {
            this.Send(new CloseStream(frame.StreamId, StreamCloseReason.Refused))
            return
        }
        if (this.streams.size >= S.MaxStreams)
        {
            this.Send(new CloseStream(frame.StreamId, StreamCloseReason.Capacity))
            return
        }
        let target: { Host: string, Port: number } | undefined
        try
        {
            target = await this.options.Targets.TargetOf(frame.Name)
        }
        catch
        {
            target = undefined
        }
        if (target === undefined || this.closed || ws.readyState !== WebSocket.OPEN)
        {
            this.Send(new CloseStream(frame.StreamId, target === undefined ? StreamCloseReason.UnknownName : StreamCloseReason.Refused))
            return
        }
        const socket = (this.options.Connect ?? TunnelSession.Dial)(target.Host, target.Port)
        const stream = new SessionStream(socket)
        this.streams.set(frame.StreamId, stream)
        socket.on(S.ErrorEvent, () => undefined)
        socket.once(S.ConnectEvent, () =>
        {
            stream.Connected = true
            if (this.streams.get(frame.StreamId) === stream)
            {
                this.Send(new StreamOpened(frame.StreamId))
            }
        })
        socket.on(S.DataEvent, (chunk: Buffer) => this.Forward(frame.StreamId, chunk, socket))
        socket.on(S.EndEvent, () => socket.end())
        socket.on(S.CloseEvent, () =>
        {
            this.paused.delete(socket)
            if (this.streams.get(frame.StreamId) === stream)
            {
                this.streams.delete(frame.StreamId)
                if (!stream.RemoteClosed)
                {
                    this.Send(new CloseStream(frame.StreamId, TunnelSession.ReasonOf(stream)))
                }
                this.CloseIfIdle()
            }
        })
    }

    private OnData(data: Buffer): void
    {
        const S = TunnelSession
        if (data.length < S.IdBytes || data.length - S.IdBytes > S.FrameBytes)
        {
            this.ws?.terminate()
            return
        }
        const stream = this.streams.get(data.readUInt32BE(0))
        if (stream !== undefined && !stream.Socket.write(data.subarray(S.IdBytes)) && stream.Socket.writableLength > (this.options.StreamBufferBytes ?? S.DefaultStreamBufferBytes))
        {
            // The tunnel is never paused for one ingress connection (the edge pings, and every other hive shares it): this stream is reset.
            stream.Overflowed = true
            stream.Socket.destroy()
        }
    }

    private Forward(id: number, chunk: Buffer, socket: Socket): void
    {
        const S = TunnelSession
        const ws = this.ws as WebSocket
        for (let at = 0; at < chunk.length; at += S.FrameBytes)
        {
            const header = Buffer.alloc(S.IdBytes)
            header.writeUInt32BE(id, 0)
            ws.send(Buffer.concat([header, chunk.subarray(at, at + S.FrameBytes)]), { binary: true }, () => this.Resume())
        }
        if (ws.bufferedAmount > S.BufferLimitBytes)
        {
            this.paused.add(socket)
            socket.pause()
        }
    }

    private Resume(): void
    {
        if ((this.ws?.bufferedAmount ?? 0) <= TunnelSession.BufferLimitBytes)
        {
            for (const socket of this.paused)
            {
                socket.resume()
            }
            this.paused.clear()
        }
    }

    private Send(frame: TunnelFrame): void
    {
        if (this.ws?.readyState === WebSocket.OPEN)
        {
            this.ws.send(TunnelFrames.Encode(frame))
        }
    }

    private CloseIfIdle(): void
    {
        if (this.draining && this.streams.size === 0 && !this.closed)
        {
            this.Close()
        }
    }

    private Lose(): void
    {
        if (this.closed)
        {
            return
        }
        this.closed = true
        clearTimeout(this.drainTimer)
        for (const stream of this.streams.values())
        {
            stream.Socket.destroy()
        }
        this.streams.clear()
        for (const handler of this.closeHandlers)
        {
            handler()
        }
    }

    /** Why a stream this side ends is over: its ingress could not be reached, could not keep up, or it simply finished. */
    private static ReasonOf(stream: SessionStream): StreamCloseReason
    {
        if (stream.Overflowed)
        {
            return StreamCloseReason.Error
        }
        return stream.Connected ? StreamCloseReason.Done : StreamCloseReason.Refused
    }

    private static Dial(host: string, port: number): Socket
    {
        return connect({ host, port })
    }
}

/** The edge did not answer `ready` (or the socket closed first). */
export class TunnelNotReadyError extends Error
{
    private static readonly ErrorName = 'TunnelNotReadyError'
    private static readonly Text = 'the edge did not admit the tunnel'

    public constructor()
    {
        super(TunnelNotReadyError.Text)
        this.name = TunnelNotReadyError.ErrorName
    }
}
