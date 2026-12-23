import type { Socket } from 'node:net'
import type { ILogger } from '@pragmatic-tech-ai/pragmatic-observability'
import type { HostChannel } from '../channel/host-channel.js'
import { ClusterNames, type IClusterDriver } from '../cluster/cluster-driver.js'
import { PlacementRecord, PlacementStep } from '../placement/placement-record.js'
import type { PlacementStore } from '../placement/placement-store.js'
import { TunnelSession, type IStreamTargets } from './tunnel-session.js'

/** The hive names the host serves and which cluster each one belongs to. */
export class HostTunnelPlan
{
    /** The steps from which a placement's cluster exists. */
    private static readonly WithCluster: ReadonlySet<PlacementStep> = new Set([
        PlacementStep.Engine, PlacementStep.Enrolment, PlacementStep.Credential, PlacementStep.Placed, PlacementStep.Upgrade,
    ])
    private static readonly IdpSuffix = '-idp'
    private static readonly LabelSeparator = '.'

    private constructor(public readonly Names: readonly string[], private readonly clusters: ReadonlyMap<string, string>)
    {
    }

    /** The two names (console, sign-in) of every placement that has a cluster, sorted, each with its cluster's name. */
    public static Of(records: readonly PlacementRecord[]): HostTunnelPlan
    {
        const P = HostTunnelPlan
        const clusters = new Map<string, string>()
        for (const record of records)
        {
            const host = record.Json.HiveHostName
            if (host !== null && P.WithCluster.has(record.Json.Step))
            {
                const at = host.indexOf(P.LabelSeparator)
                const cluster = ClusterNames.For(record.Json.PlacementId)
                clusters.set(host, cluster)
                clusters.set(host.slice(0, at) + P.IdpSuffix + host.slice(at), cluster)
            }
        }
        // The hello names at most 64 names: a host with more hives than that (HostSettings allows 32) announces the first 64, sorted.
        return new HostTunnelPlan([...clusters.keys()].sort().slice(0, HostTunnelClient.MaxNames), clusters)
    }

    public HasCluster(cluster: string): boolean
    {
        return [...this.clusters.values()].includes(cluster)
    }

    public ClusterOf(name: string): string | undefined
    {
        return this.clusters.get(name)
    }

    public Equals(names: readonly string[]): boolean
    {
        return this.Names.length === names.length && this.Names.every((name, index) => name === names[index])
    }
}

export interface HostTunnelOptions
{
    /** `wss://agent.pragmatic-tech.ai/agent/v2/tunnel`: from the channel URL the platform named at enrolment. */
    Url: string
    Channel: HostChannel
    Driver: IClusterDriver
    AgentVersion: string
    Logger: ILogger
    Now?: () => number
    /** A number in [0, 1) for the back-off jitter. */
    Random?: () => number
    /** The ingress address of a cluster is asked again after this long (a node container may get a new address). */
    AddressTtlMs?: number
    /** How a stream reaches its target (tests); default a TCP connection. */
    Connect?: (host: string, port: number) => Socket
    /** The session options the tests tighten (the watchdog, the stream buffer, the drain deadline). */
    Session?: { WatchdogMs?: number, StreamBufferBytes?: number, DrainDeadlineMs?: number }
    /** How often a dropped tunnel is looked at between two passes of the host's loop (default 5 s). */
    WatchMs?: number
    /** How often the tunnel's state is logged as one snapshot line (default 60 s). */
    SnapshotMs?: number
}

/** The host tunnel's state at one instant (for the periodic snapshot and tests). */
export interface HostTunnelSnapshot
{
    /** The active session's id, or undefined when no tunnel is up. */
    readonly Session: number | undefined
    /** The names the active plan announces. */
    readonly Names: readonly string[]
    /** Streams open on the active session. */
    readonly Streams: number
    /** The ingress address known for each cluster, and how old that answer is. */
    readonly Clusters: Readonly<Record<string, { Address: string, AgeMs: number }>>
}

/**
 * The host's one outbound tunnel (C5.2): every placed hive's two names on one WebSocket to the platform edge, each stream
 * connected to the ingress of that hive's own kind cluster (the node container's address, port 443). The platform
 * admits only the names of the hives placed on this host. When the placements change the new session is opened before
 * the old one is drained (the edge gives a name to the newest tunnel), so a hive already connected is never cut by
 * another's placement; a dropped tunnel is re-opened with jittered back-off from 1 s to 60 s. With no placed hive there is no tunnel.
 * `Refresh` is called with the placements on each pass of the host's loop.
 */
export class HostTunnelClient implements IStreamTargets
{
    public static readonly MinBackoffMs = 1000
    public static readonly MaxBackoffMs = 60_000
    public static readonly IngressPort = 443
    public static readonly DefaultAddressTtlMs = 60_000
    public static readonly DefaultWatchMs = 5000
    /** TunnelHello names at most 64 names: 32 hives, two names each. */
    public static readonly MaxNames = 64
    public static readonly DefaultSnapshotMs = 60_000
    private static readonly OpenFailedLine = 'tunnel could not be opened'
    private static readonly DroppedLine = 'tunnel dropped'
    private static readonly OpenedLine = 'tunnel opened'
    private static readonly DrainingLine = 'tunnel draining (replaced)'
    private static readonly PlanChangedLine = 'tunnel plan changed'
    private static readonly SnapshotLine = 'tunnel snapshot'
    private static readonly EventKey = 'event'
    private static readonly ErrorKey = 'error'
    private static readonly NamesKey = 'names'
    private static readonly CountKey = 'count'
    private static readonly SessionKey = 'session'
    private static readonly StreamsKey = 'streams'
    private static readonly AddedKey = 'added'
    private static readonly RemovedKey = 'removed'
    private static readonly ClustersKey = 'clusters'
    private static readonly UnknownError = 'Error'
    private static readonly OpenFailedEvent = 'tunnel-open-failed'
    private static readonly OpenedEvent = 'tunnel-opened'
    private static readonly DroppedEvent = 'tunnel-dropped'
    private static readonly DrainingEvent = 'tunnel-draining'
    private static readonly PlanChangedEvent = 'tunnel-plan-changed'
    private static readonly SnapshotEvent = 'tunnel-snapshot'

    private plan = HostTunnelPlan.Of([])
    private active: TunnelSession | undefined
    private activeSession = 0
    private sessionSeq = 0
    private busy = false
    private failures = 0
    private watch: NodeJS.Timeout | undefined
    private report: NodeJS.Timeout | undefined
    private nextAttempt = 0
    private readonly addresses = new Map<string, { Address: string, At: number }>()

    public constructor(private readonly options: HostTunnelOptions)
    {
    }

    /** One pass: take the placements' names, and open a new session when they are not the ones announced (or none is up). */
    public async Refresh(records: readonly PlacementRecord[]): Promise<void>
    {
        const previous = this.plan.Names
        this.plan = HostTunnelPlan.Of(records)
        this.ReportPlanChange(previous, this.plan.Names)
        for (const cluster of [...this.addresses.keys()])
        {
            if (!this.plan.HasCluster(cluster))
            {
                this.addresses.delete(cluster)
            }
        }
        this.EnsureWatching()
        this.EnsureReporting()
        await this.Converge()
    }

    /** Logs which names the announced set gained and lost when it changes (so a hive silently dropped from the plan is visible). */
    private ReportPlanChange(previous: readonly string[], next: readonly string[]): void
    {
        const H = HostTunnelClient
        const before = new Set(previous)
        const after = new Set(next)
        const added = next.filter(name => !before.has(name))
        const removed = previous.filter(name => !after.has(name))
        if (added.length === 0 && removed.length === 0)
        {
            return
        }
        this.options.Logger.Info(H.PlanChangedLine, { [H.EventKey]: H.PlanChangedEvent, [H.AddedKey]: added, [H.RemovedKey]: removed, [H.NamesKey]: [...next] })
    }

    /** How many clusters whose ingress address is remembered (it forgets a removed hive cluster at the next pass). */
    public get KnownClusters(): number
    {
        return this.addresses.size
    }

    /** The target of a stream for `name`: its cluster's ingress address on port 443. */
    public async TargetOf(name: string): Promise<{ Host: string, Port: number } | undefined>
    {
        const cluster = this.plan.ClusterOf(name)
        if (cluster === undefined)
        {
            return undefined
        }
        return { Host: await this.AddressOf(cluster), Port: HostTunnelClient.IngressPort }
    }

    public Stop(): void
    {
        clearInterval(this.watch)
        this.watch = undefined
        clearInterval(this.report)
        this.report = undefined
        this.active?.Close()
        this.active = undefined
    }

    /** The tunnel's state at this instant: the active session and its names/streams, and the ingress address known for each cluster. */
    public Snapshot(): HostTunnelSnapshot
    {
        const now = (this.options.Now ?? Date.now)()
        const clusters: Record<string, { Address: string, AgeMs: number }> = {}
        for (const [cluster, known] of this.addresses)
        {
            clusters[cluster] = { Address: known.Address, AgeMs: now - known.At }
        }
        return {
            Session: this.active === undefined ? undefined : this.activeSession,
            Names: [...this.plan.Names],
            Streams: this.active?.StreamCount ?? 0,
            Clusters: clusters,
        }
    }

    /** Writes the current snapshot as one log line (periodically, and once per `Refresh` is not needed: the timer covers it). */
    public LogSnapshot(): void
    {
        const H = HostTunnelClient
        const snapshot = this.Snapshot()
        this.options.Logger.Info(H.SnapshotLine, {
            [H.EventKey]: H.SnapshotEvent,
            [H.SessionKey]: snapshot.Session,
            [H.StreamsKey]: snapshot.Streams,
            [H.CountKey]: snapshot.Names.length,
            [H.NamesKey]: snapshot.Names,
            [H.ClustersKey]: snapshot.Clusters,
        })
    }

    /** Between two passes of the host's loop (30 s) a dropped tunnel is looked at every few seconds, so it is back well inside a minute. */
    private EnsureWatching(): void
    {
        if (this.watch === undefined)
        {
            this.watch = setInterval(() => void this.Converge().catch(() => undefined), this.options.WatchMs ?? HostTunnelClient.DefaultWatchMs)
            this.watch.unref()
        }
    }

    /** Logs a state snapshot on a steady cadence, so the tunnel's state is in the log even when nothing is going wrong. */
    private EnsureReporting(): void
    {
        if (this.report === undefined)
        {
            this.report = setInterval(() => this.LogSnapshot(), this.options.SnapshotMs ?? HostTunnelClient.DefaultSnapshotMs)
            this.report.unref()
        }
    }

    /** The wait before attempt `attempt` (1-based): 1 s, doubling to 60 s, spread over 50-100% of it by `jitter`. */
    public static BackoffMs(attempt: number, jitter: number): number
    {
        const H = HostTunnelClient
        return Math.round(Math.min(H.MaxBackoffMs, H.MinBackoffMs * 2 ** Math.max(0, attempt - 1)) * (0.5 + 0.5 * jitter))
    }

    private async Converge(): Promise<void>
    {
        const H = HostTunnelClient
        if (this.busy)
        {
            return
        }
        this.busy = true
        try
        {
            if (this.plan.Names.length === 0)
            {
                this.active?.Drain()
                this.active = undefined
                return
            }
            const current = this.active
            if (current !== undefined && !current.Closed && this.plan.Equals(current.Names))
            {
                return
            }
            if ((this.options.Now ?? Date.now)() < this.nextAttempt)
            {
                return
            }
            const next = this.NewSession(this.plan.Names)
            try
            {
                await next.Open()
            }
            catch (error)
            {
                this.failures += 1
                this.nextAttempt = (this.options.Now ?? Date.now)() + H.BackoffMs(this.failures, (this.options.Random ?? Math.random)())
                this.options.Logger.Warn(H.OpenFailedLine, { [H.EventKey]: H.OpenFailedEvent, [H.ErrorKey]: error instanceof Error ? error.name : H.UnknownError })
                return
            }
            this.failures = 0
            this.sessionSeq += 1
            const session = this.sessionSeq
            if (current !== undefined)
            {
                this.options.Logger.Info(H.DrainingLine, { [H.EventKey]: H.DrainingEvent, [H.SessionKey]: this.activeSession, [H.StreamsKey]: current.StreamCount })
                current.Drain()
            }
            this.active = next
            this.activeSession = session
            next.OnClosed(() => this.Dropped(next, session))
            this.options.Logger.Info(H.OpenedLine, { [H.EventKey]: H.OpenedEvent, [H.SessionKey]: session, [H.CountKey]: next.Names.length, [H.NamesKey]: [...next.Names] })
        }
        finally
        {
            this.busy = false
        }
    }

    /** The active session went away (not replaced): the next pass opens another after a short wait. */
    private Dropped(session: TunnelSession, id: number): void
    {
        const H = HostTunnelClient
        if (this.active === session)
        {
            this.active = undefined
            this.nextAttempt = (this.options.Now ?? Date.now)() + H.BackoffMs(1, (this.options.Random ?? Math.random)())
            this.options.Logger.Warn(H.DroppedLine, { [H.EventKey]: H.DroppedEvent, [H.SessionKey]: id })
        }
    }

    private NewSession(names: readonly string[]): TunnelSession
    {
        return new TunnelSession({
            Url: this.options.Url, Channel: this.options.Channel, Names: names, Targets: this, AgentVersion: this.options.AgentVersion,
            ...(this.options.Connect === undefined ? {} : { Connect: this.options.Connect }), ...(this.options.Session ?? {}),
        })
    }

    private async AddressOf(cluster: string): Promise<string>
    {
        const now = (this.options.Now ?? Date.now)()
        const known = this.addresses.get(cluster)
        if (known !== undefined && now - known.At < (this.options.AddressTtlMs ?? HostTunnelClient.DefaultAddressTtlMs))
        {
            return known.Address
        }
        const address = await this.options.Driver.IngressAddressOf(cluster)
        this.addresses.set(cluster, { Address: address, At: now })
        return address
    }
}

/** The work loop's tunnel stage: the placements on disk to the tunnel client (HostAgentLoop). */
export class HostTunnelPass
{
    public constructor(private readonly store: PlacementStore, private readonly tunnel: HostTunnelClient)
    {
    }

    public async Refresh(): Promise<void>
    {
        await this.tunnel.Refresh(await this.store.All())
    }

    public Stop(): void
    {
        this.tunnel.Stop()
    }
}
