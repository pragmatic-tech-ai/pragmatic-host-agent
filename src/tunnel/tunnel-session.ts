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
    private static readonly IdBytes = 4
    private static readonly MessageEvent = 'message'
    private static readonly OpenEvent = 'open'
    private static readonly CloseEvent = 'close'
    private static readonly ErrorEvent = 'error'
    private static readonly DataEvent = 'data'
    private static readonly EndEvent = 'end'
    private static readonly DrainEvent = 'drain'
    private static readonly ConnectEvent = 'connect'

    private ws: WebSocket | undefined
    private ready = false
    private closed = false
    private draining = false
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
            ws.on(S.ErrorEvent, error => reject(error))
            ws.on(S.OpenEvent, () =>
            {
                ws.send(o.Channel.Sign(MessageKind.TunnelHello, TunnelHello.Create(o.Names, o.AgentVersion)).Encode())
                timer = setTimeout(() => ws.terminate(), S.ReadyTimeoutMs)
            })
            ws.on(S.CloseEvent, () =>
            {
                clearTimeout(timer)
                this.Lose()
                reject(new TunnelNotReadyError())
            })
            ws.on(S.MessageEvent, (data: Buffer, isBinary: boolean) =>
            {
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

    /** No new work is expected: the session closes as soon as its last stream ends (at once when it has none). */
    public Drain(): void
    {
        this.draining = true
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
            if (this.streams.get(frame.StreamId) === stream)
            {
                this.Send(new StreamOpened(frame.StreamId))
            }
        })
        socket.on(S.DataEvent, (chunk: Buffer) => this.Forward(frame.StreamId, chunk, socket))
        socket.on(S.DrainEvent, () => ws.resume())
        socket.on(S.EndEvent, () => socket.end())
        socket.on(S.CloseEvent, () =>
        {
            this.paused.delete(socket)
            if (this.streams.get(frame.StreamId) === stream)
            {
                this.streams.delete(frame.StreamId)
                if (!stream.RemoteClosed)
                {
                    this.Send(new CloseStream(frame.StreamId, StreamCloseReason.Done))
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
        if (stream !== undefined && !stream.Socket.write(data.subarray(S.IdBytes)))
        {
            this.ws?.pause()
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
