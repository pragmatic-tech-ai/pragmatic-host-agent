import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import {
    ClusterKind, CloseStream, MessageKind, OpenStream, SignedEnvelope, StreamCloseReason, StreamOpened, TunnelFrames, TunnelHello, TunnelReady,
} from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { FakeAgentChannel, FakeClock, FakeHostAgent, FakePlatform } from '@pragmatic-tech-ai/pragmatic-hive-protocol/testing'
import { NullLogger, type ILogger, type LogFields } from '@pragmatic-tech-ai/pragmatic-observability'
import { HostChannel } from '../../channel/host-channel.js'
import { ClusterNames } from '../../cluster/cluster-driver.js'
import { HostEnrolmentState } from '../../enrolment/host-enrolment-state.js'
import { PlacementRecord, PlacementStep, type PlacementRecordJson } from '../../placement/placement-record.js'
import { FakeClusterDriver } from '../../placement/tests/placement-fixture.js'
import { HostTunnelClient, HostTunnelPlan } from '../host-tunnel-client.js'
import { TunnelUrl } from '../tunnel-url.js'

class FakeEdge
{
    public readonly Sessions: WebSocket[] = []
    public readonly Hellos: SignedEnvelope[] = []
    public Url = ''
    public Refuse = false
    private readonly server = new WebSocketServer({ host: '127.0.0.1', port: 0 })

    public async Start(): Promise<void>
    {
        await once(this.server, 'listening')
        this.Url = 'ws://127.0.0.1:' + String((this.server.address() as { port: number }).port) + '/agent/v2/tunnel'
        this.server.on('connection', ws =>
        {
            this.Sessions.push(ws)
            ws.once('message', (data: Buffer) =>
            {
                const hello = SignedEnvelope.Decode(data.toString())
                this.Hellos.push(hello)
                if (this.Refuse)
                {
                    ws.close(1008)
                    return
                }
                ws.send(TunnelFrames.Encode(new TunnelReady([...TunnelHello.Parse(hello.Body).Names])))
            })
        })
    }

    public async Stop(): Promise<void>
    {
        for (const client of this.server.clients)
        {
            client.terminate()
        }
        await new Promise<void>(resolve => this.server.close(() => resolve()))
    }

    public Next(ws: WebSocket): Promise<{ Text?: string, Binary?: Buffer }>
    {
        return new Promise(resolve => ws.once('message', (data: Buffer, isBinary: boolean) => resolve(isBinary ? { Binary: data } : { Text: data.toString() })))
    }

    public NamesOf(session: number): string[]
    {
        return [...TunnelHello.Parse((this.Hellos[session] as SignedEnvelope).Body).Names]
    }
}

/** A hive ingress in memory: a TCP server that answers each chunk with a tag and what it got. */
class FakeIngress
{
    public readonly Received: Buffer[] = []
    public readonly Sockets: Socket[] = []
    public Port = 0
    /** The first connection never reads what it is sent (a stuck ingress). */
    public StallFirst = false
    private readonly server: Server

    public constructor(private readonly tag: string)
    {
        this.server = createServer(socket =>
        {
            this.Sockets.push(socket)
            if (this.StallFirst && this.Sockets.length === 1)
            {
                socket.pause()
                socket.on('error', () => undefined)
                return
            }
            socket.on('data', (chunk: Buffer) =>
            {
                this.Received.push(chunk)
                socket.write(Buffer.concat([Buffer.from(this.tag + ':'), chunk]))
            })
            socket.on('error', () => undefined)
        })
    }

    public async Start(): Promise<void>
    {
        await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
        this.Port = (this.server.address() as { port: number }).port
    }

    public async Stop(): Promise<void>
    {
        for (const socket of this.Sockets)
        {
            socket.destroy()
        }
        await new Promise<void>(resolve => this.server.close(() => resolve()))
    }
}

/** An ILogger that keeps every record, so a test can read the structured events the tunnel emitted. */
class CapturingLogger implements ILogger
{
    public readonly Records: Array<{ Message: string, Fields: LogFields }> = []

    public Info(message: string, fields: LogFields = {}): void
    {
        this.Records.push({ Message: message, Fields: fields })
    }

    public Warn(message: string, fields: LogFields = {}): void
    {
        this.Records.push({ Message: message, Fields: fields })
    }

    public Error(message: string, fields: LogFields = {}): void
    {
        this.Records.push({ Message: message, Fields: fields })
    }

    public Child(): ILogger
    {
        return this
    }

    /** The fields of every record whose `event` field equals `event`. */
    public Events(event: string): LogFields[]
    {
        return this.Records.filter(record => record.Fields.event === event).map(record => record.Fields)
    }
}

class TunnelWorld
{
    public static readonly AcmeConsole = 'acme-aaaa.hives.pragmatic-tech.ai'
    public static readonly AcmeIdp = 'acme-aaaa-idp.hives.pragmatic-tech.ai'
    public static readonly GlobexConsole = 'globex-bbbb.hives.pragmatic-tech.ai'
    public static readonly GlobexIdp = 'globex-bbbb-idp.hives.pragmatic-tech.ai'
    public readonly Edge = new FakeEdge()
    public readonly Acme = new FakeIngress('acme')
    public readonly Globex = new FakeIngress('globex')
    public readonly Driver = new FakeClusterDriver()
    public Clock = 1_000_000
    public Client!: HostTunnelClient
    public Options: Partial<ConstructorParameters<typeof HostTunnelClient>[0]> = {}

    public async Start(random: () => number = () => 0): Promise<void>
    {
        await this.Edge.Start()
        await this.Acme.Start()
        await this.Globex.Start()
        const clock = new FakeClock()
        const platform = new FakePlatform(clock)
        const agent = new FakeHostAgent(new FakeAgentChannel(platform), clock)
        const enrolment = await agent.Enrol(platform.IssueHostCode(), 'host-1', ClusterKind.Kind)
        const channel = new HostChannel(agent.Key, new HostEnrolmentState(enrolment.HostId, enrolment.SealingKey, enrolment.ChannelUrl, enrolment.TrustRoot), new FakeAgentChannel(platform), clock)
        for (const id of ['p-1', 'p-2'])
        {
            this.Driver.Clusters.set(ClusterNames.For(id), undefined as never)
        }
        // Cluster addresses: acme answers at 10.0.0.1, globex at 10.0.0.2; both listen on 443 in the cluster, here on a local port.
        const addresses = new Map([[ClusterNames.For('p-1'), '10.0.0.1'], [ClusterNames.For('p-2'), '10.0.0.2']])
        this.Driver.IngressAddressOf = (name: string): Promise<string> => (addresses.has(name) ? Promise.resolve(addresses.get(name) as string) : Promise.reject(new Error('no such cluster')))
        this.Client = new HostTunnelClient({
            Url: this.Edge.Url, Channel: channel, Driver: this.Driver, AgentVersion: '0.1.8', Logger: new NullLogger(), Now: () => this.Clock, Random: random,
            Connect: (host: string): Socket => connect({ host: '127.0.0.1', port: host === '10.0.0.1' ? this.Acme.Port : this.Globex.Port }),
            ...this.Options,
        })
    }

    public async Stop(): Promise<void>
    {
        this.Client.Stop()
        await this.Edge.Stop()
        await this.Acme.Stop()
        await this.Globex.Stop()
    }

    public static Placement(id: string, host: string | null, step: PlacementStep = PlacementStep.Placed): PlacementRecord
    {
        const json: PlacementRecordJson = {
            PlacementId: id, Tenant: 'acme', Version: 1, Step: step, EngineVersion: '0.1.0', ChartDigest: null, HiveHostName: host, InstalledVersion: null, InstalledDigest: null,
            EnrolmentCode: null, Port: 16444, Rotation: 0, CredentialIssuedAt: null, EnrolmentDeadline: null, Attempts: 0, PendingResult: null,
        }
        return new PlacementRecord(json)
    }

    public static async Until(condition: () => boolean, ms = 3000): Promise<void>
    {
        const end = Date.now() + ms
        while (!condition() && Date.now() < end)
        {
            await new Promise(resolve => setTimeout(resolve, 10))
        }
        assert.ok(condition(), 'timed out waiting')
    }
}

describe('HostTunnelClient', () =>
{
    const worlds: TunnelWorld[] = []
    after(async () =>
    {
        for (const world of worlds)
        {
            await world.Stop()
        }
    })

    async function started(random?: () => number, setup?: (world: TunnelWorld) => void): Promise<TunnelWorld>
    {
        const world = new TunnelWorld()
        worlds.push(world)
        setup?.(world)
        await world.Start(random)
        return world
    }

    it('announces the names of placed hives and re-announces after a placement changes', async () =>
    {
        const world = await started()
        const acme = TunnelWorld.Placement('p-1', TunnelWorld.AcmeConsole)
        await world.Client.Refresh([acme])
        assert.deepEqual(world.Edge.NamesOf(0), [TunnelWorld.AcmeConsole, TunnelWorld.AcmeIdp].sort())
        assert.equal(world.Edge.Hellos[0]?.Kind, MessageKind.TunnelHello)
        assert.equal(world.Edge.Hellos[0]?.Issuer.Role, 'host')
        await world.Client.Refresh([acme])
        assert.equal(world.Edge.Sessions.length, 1, 'the same placements: the same tunnel')
        const globex = TunnelWorld.Placement('p-2', TunnelWorld.GlobexConsole)
        await world.Client.Refresh([acme, globex])
        assert.equal(world.Edge.Sessions.length, 2)
        assert.deepEqual(world.Edge.NamesOf(1), [TunnelWorld.AcmeConsole, TunnelWorld.AcmeIdp, TunnelWorld.GlobexConsole, TunnelWorld.GlobexIdp].sort())
        await TunnelWorld.Until(() => (world.Edge.Sessions[0] as WebSocket).readyState === 3, 3000)
    })

    it('logs which names the announced set gains and loses when the plan changes', async () =>
    {
        const log = new CapturingLogger()
        const world = await started(undefined, w => { w.Options = { Logger: log } })
        const acme = TunnelWorld.Placement('p-1', TunnelWorld.AcmeConsole)
        await world.Client.Refresh([acme])
        const gained = log.Events('tunnel-plan-changed')
        assert.equal(gained.length, 1)
        assert.deepEqual([...(gained[0]?.added as string[])].sort(), [TunnelWorld.AcmeConsole, TunnelWorld.AcmeIdp].sort())
        await world.Client.Refresh([])
        const lost = log.Events('tunnel-plan-changed').at(-1)
        assert.deepEqual([...(lost?.removed as string[])].sort(), [TunnelWorld.AcmeConsole, TunnelWorld.AcmeIdp].sort())
    })

    it('snapshots the active session and the plan it announces', async () =>
    {
        const world = await started()
        await world.Client.Refresh([TunnelWorld.Placement('p-1', TunnelWorld.AcmeConsole)])
        const snapshot = world.Client.Snapshot()
        assert.notEqual(snapshot.Session, undefined, 'a tunnel is up')
        assert.deepEqual([...snapshot.Names].sort(), [TunnelWorld.AcmeConsole, TunnelWorld.AcmeIdp].sort())
        assert.equal(snapshot.Streams, 0)
    })

    it('only a placement with a cluster, a name and a live step is announced', () =>
    {
        const records = [
            TunnelWorld.Placement('p-1', TunnelWorld.AcmeConsole, PlacementStep.Cluster),
            TunnelWorld.Placement('p-2', TunnelWorld.GlobexConsole, PlacementStep.Removed),
            TunnelWorld.Placement('p-3', null),
            TunnelWorld.Placement('p-4', 'zed-cccc.hives.pragmatic-tech.ai', PlacementStep.Upgrade),
        ]
        assert.deepEqual([...HostTunnelPlan.Of(records).Names], ['zed-cccc-idp.hives.pragmatic-tech.ai', 'zed-cccc.hives.pragmatic-tech.ai'])
        assert.equal(HostTunnelPlan.Of(records).ClusterOf('zed-cccc-idp.hives.pragmatic-tech.ai'), ClusterNames.For('p-4'))
    })

    it('routes each name\'s streams to its cluster\'s ingress', async () =>
    {
        const world = await started()
        await world.Client.Refresh([TunnelWorld.Placement('p-1', TunnelWorld.AcmeConsole), TunnelWorld.Placement('p-2', TunnelWorld.GlobexConsole)])
        const ws = world.Edge.Sessions[0] as WebSocket
        const header = (id: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(id, 0); return b }
        for (const [id, name, tag] of [[1, TunnelWorld.AcmeConsole, 'acme'], [2, TunnelWorld.GlobexIdp, 'globex'], [3, TunnelWorld.AcmeIdp, 'acme']] as const)
        {
            const opened = world.Edge.Next(ws)
            ws.send(TunnelFrames.Encode(new OpenStream(id, name)))
            assert.deepEqual(TunnelFrames.Decode((await opened).Text as string).ToJson(), new StreamOpened(id).ToJson())
            const answer = world.Edge.Next(ws)
            ws.send(Buffer.concat([header(id), Buffer.from('hello ' + name)]), { binary: true })
            const reply = (await answer).Binary as Buffer
            assert.equal(reply.readUInt32BE(0), id)
            assert.equal(reply.subarray(4).toString(), tag + ':hello ' + name)
        }
        assert.equal(world.Acme.Sockets.length, 2)
        assert.equal(world.Globex.Sockets.length, 1)
    })

    it('a name the host does not serve, or whose cluster has no address, is closed', async () =>
    {
        const world = await started()
        await world.Client.Refresh([TunnelWorld.Placement('p-1', TunnelWorld.AcmeConsole)])
        const ws = world.Edge.Sessions[0] as WebSocket
        const unknown = world.Edge.Next(ws)
        ws.send(TunnelFrames.Encode(new OpenStream(1, TunnelWorld.GlobexConsole)))
        const frame = TunnelFrames.Decode((await unknown).Text as string)
        assert.ok(frame instanceof CloseStream && frame.Reason === StreamCloseReason.UnknownName)
        world.Driver.IngressAddressOf = (): Promise<string> => Promise.reject(new Error('the node is gone'))
        const gone = world.Edge.Next(ws)
        ws.send(TunnelFrames.Encode(new OpenStream(2, TunnelWorld.AcmeConsole)))
        const refusal = TunnelFrames.Decode((await gone).Text as string)
        assert.ok(refusal instanceof CloseStream && refusal.Reason === StreamCloseReason.UnknownName)
    })

    it('a removed placement\'s names are dropped, and with no hive placed there is no tunnel', async () =>
    {
        const world = await started()
        const acme = TunnelWorld.Placement('p-1', TunnelWorld.AcmeConsole)
        const globex = TunnelWorld.Placement('p-2', TunnelWorld.GlobexConsole)
        await world.Client.Refresh([acme, globex])
        await world.Client.Refresh([acme, TunnelWorld.Placement('p-2', TunnelWorld.GlobexConsole, PlacementStep.Removed)])
        assert.equal(world.Edge.Sessions.length, 2)
        assert.deepEqual(world.Edge.NamesOf(1), [TunnelWorld.AcmeConsole, TunnelWorld.AcmeIdp].sort())
        const second = world.Edge.Sessions[1] as WebSocket
        const opened = world.Edge.Next(second)
        second.send(TunnelFrames.Encode(new OpenStream(1, TunnelWorld.GlobexConsole)))
        const frame = TunnelFrames.Decode((await opened).Text as string)
        assert.ok(frame instanceof CloseStream && frame.Reason === StreamCloseReason.UnknownName, 'the removed hive is not served any more')
        await world.Client.Refresh([])
        await TunnelWorld.Until(() => second.readyState === 3)
        await world.Client.Refresh([])
        assert.equal(world.Edge.Sessions.length, 2, 'nothing to announce: no new tunnel')
    })

    it('a replaced session keeps its streams until they end (a hive connected stays connected)', async () =>
    {
        const world = await started()
        const acme = TunnelWorld.Placement('p-1', TunnelWorld.AcmeConsole)
        await world.Client.Refresh([acme])
        const first = world.Edge.Sessions[0] as WebSocket
        const opened = world.Edge.Next(first)
        first.send(TunnelFrames.Encode(new OpenStream(1, TunnelWorld.AcmeConsole)))
        await opened
        await world.Client.Refresh([acme, TunnelWorld.Placement('p-2', TunnelWorld.GlobexConsole)])
        assert.equal(world.Edge.Sessions.length, 2)
        await new Promise(resolve => setTimeout(resolve, 100))
        assert.equal(first.readyState, 1, 'the first tunnel is still open: a stream is on it')
        const closing = world.Edge.Next(first)
        first.send(TunnelFrames.Encode(new CloseStream(1, StreamCloseReason.Done)))
        void closing
        await TunnelWorld.Until(() => first.readyState === 3)
    })

    it('an ingress that cannot keep up gets its stream reset; the shared tunnel is never paused for it', async () =>
    {
        const world = await started(undefined, w =>
        {
            w.Acme.StallFirst = true
            w.Options = { Session: { StreamBufferBytes: 300_000 } }
        })
        await world.Client.Refresh([TunnelWorld.Placement('p-1', TunnelWorld.AcmeConsole), TunnelWorld.Placement('p-2', TunnelWorld.GlobexConsole)])
        const ws = world.Edge.Sessions[0] as WebSocket
        const opened = world.Edge.Next(ws)
        ws.send(TunnelFrames.Encode(new OpenStream(1, TunnelWorld.AcmeConsole)))
        await opened
        const seen: Array<ReturnType<typeof TunnelFrames.Decode>> = []
        ws.on('message', (data: Buffer, isBinary: boolean) =>
        {
            if (!isBinary)
            {
                seen.push(TunnelFrames.Decode(data.toString()))
            }
        })
        const header = Buffer.alloc(4)
        header.writeUInt32BE(1, 0)
        for (let index = 0; index < 60; index += 1)
        {
            ws.send(Buffer.concat([header, Buffer.alloc(60_000, 3)]), { binary: true })
        }
        await TunnelWorld.Until(() => seen.some(frame => frame instanceof CloseStream && frame.StreamId === 1 && frame.Reason === StreamCloseReason.Error), 5000)
        assert.equal(ws.readyState, 1)
        const second = world.Edge.Next(ws)
        ws.send(TunnelFrames.Encode(new OpenStream(2, TunnelWorld.GlobexConsole)))
        assert.deepEqual(TunnelFrames.Decode((await second).Text as string).ToJson(), new StreamOpened(2).ToJson())
    })

    it('a stream whose ingress cannot be reached is refused, not done', async () =>
    {
        const world = await started()
        await world.Client.Refresh([TunnelWorld.Placement('p-1', TunnelWorld.AcmeConsole)])
        const ws = world.Edge.Sessions[0] as WebSocket
        await world.Acme.Stop()
        const answer = world.Edge.Next(ws)
        ws.send(TunnelFrames.Encode(new OpenStream(1, TunnelWorld.AcmeConsole)))
        const frame = TunnelFrames.Decode((await answer).Text as string)
        assert.ok(frame instanceof CloseStream && frame.Reason === StreamCloseReason.Refused)
    })

    it('a tunnel the edge falls silent on is dropped, and a watching client opens it again between two passes of the loop', async () =>
    {
        const world = await started(() => 0, w =>
        {
            w.Options = { Session: { WatchdogMs: 150 }, WatchMs: 40 }
        })
        const acme = TunnelWorld.Placement('p-1', TunnelWorld.AcmeConsole)
        await world.Client.Refresh([acme])
        await TunnelWorld.Until(() => (world.Edge.Sessions[0] as WebSocket).readyState === 3, 3000)
        world.Clock += 600
        await TunnelWorld.Until(() => world.Edge.Sessions.length >= 2, 3000)
    })

    it('a replaced session refuses new streams and closes at its drain deadline whatever is left', async () =>
    {
        const world = await started(undefined, w =>
        {
            w.Options = { Session: { DrainDeadlineMs: 150 } }
        })
        const acme = TunnelWorld.Placement('p-1', TunnelWorld.AcmeConsole)
        await world.Client.Refresh([acme])
        const first = world.Edge.Sessions[0] as WebSocket
        const opened = world.Edge.Next(first)
        first.send(TunnelFrames.Encode(new OpenStream(1, TunnelWorld.AcmeConsole)))
        await opened
        await world.Client.Refresh([acme, TunnelWorld.Placement('p-2', TunnelWorld.GlobexConsole)])
        const refused = world.Edge.Next(first)
        first.send(TunnelFrames.Encode(new OpenStream(2, TunnelWorld.AcmeConsole)))
        const frame = TunnelFrames.Decode((await refused).Text as string)
        assert.ok(frame instanceof CloseStream && frame.Reason === StreamCloseReason.Refused, 'a drained session takes no new stream')
        await TunnelWorld.Until(() => first.readyState === 3, 3000)
    })

    it('forgets the ingress address of a cluster that is gone, and announces at most 64 names', async () =>
    {
        const world = await started()
        const acme = TunnelWorld.Placement('p-1', TunnelWorld.AcmeConsole)
        await world.Client.Refresh([acme, TunnelWorld.Placement('p-2', TunnelWorld.GlobexConsole)])
        const ws = world.Edge.Sessions[0] as WebSocket
        for (const [id, name] of [[1, TunnelWorld.AcmeConsole], [2, TunnelWorld.GlobexConsole]] as const)
        {
            const opened = world.Edge.Next(ws)
            ws.send(TunnelFrames.Encode(new OpenStream(id, name)))
            await opened
        }
        assert.equal(world.Client.KnownClusters, 2)
        await world.Client.Refresh([acme])
        assert.equal(world.Client.KnownClusters, 1)
        const many = Array.from({ length: 40 }, (_, index) => TunnelWorld.Placement('p-' + String(index + 10), 'tenant' + String(index).padStart(2, '0') + '-abcd.hives.pragmatic-tech.ai'))
        assert.equal(HostTunnelPlan.Of(many).Names.length, 64)
    })

    it('re-opens a dropped tunnel only after the back-off, and backs off longer while the edge refuses', async () =>
    {
        const world = await started(() => 0)
        const acme = TunnelWorld.Placement('p-1', TunnelWorld.AcmeConsole)
        await world.Client.Refresh([acme])
        ;(world.Edge.Sessions[0] as WebSocket).terminate()
        await TunnelWorld.Until(() => (world.Edge.Sessions[0] as WebSocket).readyState === 3)
        await new Promise(resolve => setTimeout(resolve, 50))
        await world.Client.Refresh([acme])
        assert.equal(world.Edge.Sessions.length, 1, 'inside the first back-off (500 ms): not yet')
        world.Clock += 600
        world.Edge.Refuse = true
        await world.Client.Refresh([acme])
        assert.equal(world.Edge.Sessions.length, 2, 'after it: a new tunnel, refused by the edge')
        world.Clock += 400
        await world.Client.Refresh([acme])
        assert.equal(world.Edge.Sessions.length, 2, 'a refusal waits 500 ms')
        world.Clock += 200
        await world.Client.Refresh([acme])
        assert.equal(world.Edge.Sessions.length, 3, 'then tries again, refused again')
        world.Clock += 600
        await world.Client.Refresh([acme])
        assert.equal(world.Edge.Sessions.length, 3, 'the second refusal waits 1 s')
        world.Clock += 500
        world.Edge.Refuse = false
        await world.Client.Refresh([acme])
        assert.equal(world.Edge.Sessions.length, 4)
        assert.equal(HostTunnelClient.BackoffMs(8, 1), 60_000)
    })
})

describe('tunnel url and the ingress address', () =>
{
    it('the tunnel url is the channel url over wss', () =>
    {
        assert.equal(TunnelUrl.Of('https://agent.pragmatic-tech.ai/'), 'wss://agent.pragmatic-tech.ai/agent/v2/tunnel')
    })
})
