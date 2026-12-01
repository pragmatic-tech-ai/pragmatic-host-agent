import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HttpAgentChannel, SigningPublicKey, SystemProtocolClock, type IProtocolClock } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import { StructuredLogger, type ILogger } from '@pragmatic-tech-ai/pragmatic-observability'
import { HostChannel } from './channel/host-channel.js'
import { KindClusterDriver } from './cluster/kind-cluster-driver.js'
import { PortAllocator } from './cluster/port-allocator.js'
import { ClusterCredentialIssuer } from './credential/cluster-credential-issuer.js'
import { FileEnrolmentCodeSource, HostEnrolment, HostEnrolmentFailure, HostEnrolmentRefusedError } from './enrolment/host-enrolment.js'
import { HostEnrolmentStore, type HostEnrolmentState } from './enrolment/host-enrolment-state.js'
import { EngineInstaller } from './engine/engine-installer.js'
import { HostAgentComponent } from './host-agent-component.js'
import { HostAgentLoop, RepeatingTask } from './host-agent-loop.js'
import { HostAgentShutdown } from './host-agent-shutdown.js'
import { HostIdentity } from './identity/host-identity.js'
import { KubectlHostedKubeFactory } from './kube/hosted-kube.js'
import { HostTunnelClient, HostTunnelPass } from './tunnel/host-tunnel-client.js'
import { TunnelUrl } from './tunnel/tunnel-url.js'
import { PlacementPuller } from './placement/placement-puller.js'
import { PlacementReconciler } from './placement/placement-reconciler.js'
import { TimerDelay, type IDelay } from './process/delay.js'
import { PlacementStore } from './placement/placement-store.js'
import { NodeProcessRunner } from './process/process-runner.js'
import { CapacityReporter } from './report/capacity-reporter.js'
import { DockerMachineProbe } from './report/machine-probe.js'
import { HostSettings } from './settings/host-settings.js'
import { StateFiles } from './state/state-files.js'
import { StateLock, StateLockHeldError } from './state/state-lock.js'

/** The trust root file does not hold an Ed25519 public key (SPKI PEM). */
export class TrustRootUnreadableError extends Error
{
    private static readonly ErrorName = 'TrustRootUnreadableError'
    private static readonly Text = 'PRAGMATIC_HOST_TRUST_ROOT_FILE does not hold the platform signing key (an Ed25519 SPKI PEM)'

    public constructor()
    {
        super(TrustRootUnreadableError.Text)
        this.name = TrustRootUnreadableError.ErrorName
    }
}

/**
 * The host agent (pragmatic-host-agentd): reads its settings, loads or creates the host key, enrols the machine once
 * (retrying while the platform is unreachable; a refused code stops the agent), then runs the report and placement
 * loops (HostAgentLoop) with the kind driver, helm and kubectl from its image. It holds the state directory's lock
 * (StateLock) from before the key is read until it exits: a second agent on the same directory waits until that lock goes
 * stale, one whose lock was taken over stops, and a graceful stop (SIGTERM, SIGINT) releases it (HostAgentShutdown).
 */
export class HostAgentMain
{
    private static readonly Utf8 = 'utf8'
    private static readonly EnrolRetryMs = 30_000
    private static readonly StartFailedPrefix = 'pragmatic-host-agentd failed to start: '
    private static readonly UnknownError = 'unknown error'
    private static readonly EventKey = 'event'
    private static readonly HostKey = 'hostId'
    private static readonly StartFailedEvent = 'start-failed'
    private static readonly EnrolRetryLine = 'host enrolment unavailable: retrying'
    private static readonly EnrolRetryEvent = 'enrol-retry'
    private static readonly StartedLine = 'pragmatic-host-agentd started'
    private static readonly StartedEvent = 'startup'
    private static readonly LockLostLine = 'the state directory lock was taken over: stopping'
    private static readonly LockLostEvent = 'lock-lost'
    private static readonly PathSeparator = '/'
    private static readonly Parent = '..'

    private constructor()
    {
    }

    public static async Run(env: NodeJS.ProcessEnv = process.env): Promise<HostAgentLoop>
    {
        const M = HostAgentMain
        const settings = HostSettings.FromEnv(env)
        const logger = StructuredLogger.ToStdout()
        const clock = new SystemProtocolClock()
        const files = new StateFiles(settings.StateDir)
        await files.EnsureDir()
        const lock = new StateLock(files)
        // A lock left by a crashed agent goes stale within StaleMs: wait for it here rather than exit into docker's backoff.
        const delay = new TimerDelay()
        await lock.AcquireWhenFree(delay, logger)
        const shutdown = new HostAgentShutdown(lock, logger).Install()
        const heartbeat = new RepeatingTask(HostAgentLoop.IntervalMs, () => M.Heartbeat(lock, shutdown, logger))
        shutdown.Add(heartbeat)
        heartbeat.Start()
        const trustRoot = await M.TrustRoot(settings.TrustRootFile)
        const key = await HostIdentity.LoadOrCreate(files)
        const enrolment = new HostEnrolment({
            Key: key, Channel: new HttpAgentChannel(settings.ChannelUrl), Store: new HostEnrolmentStore(files, trustRoot), PinnedTrustRoot: trustRoot,
            MachineName: settings.MachineName, MeshAddress: settings.MeshAddress, AgentVersion: HostAgentComponent.Version, Clock: clock,
        })
        const state = await M.Enrol(enrolment, new FileEnrolmentCodeSource(settings.EnrolmentCodeFile), logger, delay)
        const channel = new HostChannel(key, state, new HttpAgentChannel(state.ChannelUrl), clock)
        const loop = M.Wire(settings, files, state, channel, clock, logger)
        logger.Info(M.StartedLine, { [M.EventKey]: M.StartedEvent, [M.HostKey]: state.HostId })
        shutdown.Add(loop)
        loop.Start()
        return loop
    }

    /** The enrolment, retried while the platform is unavailable; any other refusal stops the start. */
    public static async Enrol(enrolment: HostEnrolment, codes: FileEnrolmentCodeSource, logger: ILogger, delay: IDelay): Promise<HostEnrolmentState>
    {
        const M = HostAgentMain
        for (;;)
        {
            try
            {
                return await enrolment.EnsureEnrolled(codes)
            }
            catch (error)
            {
                if (!(error instanceof HostEnrolmentRefusedError) || error.Failure !== HostEnrolmentFailure.Unavailable)
                {
                    throw error
                }
                logger.Warn(M.EnrolRetryLine, { [M.EventKey]: M.EnrolRetryEvent })
                await delay.Wait(M.EnrolRetryMs)
            }
        }
    }

    /** Refreshes the lock; a lock taken over by another agent stops this one. */
    public static async Heartbeat(lock: StateLock, shutdown: HostAgentShutdown, logger: ILogger): Promise<void>
    {
        const M = HostAgentMain
        try
        {
            await lock.Refresh()
        }
        catch (error)
        {
            if (error instanceof StateLockHeldError)
            {
                logger.Error(M.LockLostLine, { [M.EventKey]: M.LockLostEvent })
                shutdown.Abandon()
            }
        }
    }

    public static Fail(error: unknown): void
    {
        StructuredLogger.ToStdout().Error(HostAgentMain.StartFailedPrefix + (error instanceof Error ? error.message : HostAgentMain.UnknownError), { [HostAgentMain.EventKey]: HostAgentMain.StartFailedEvent })
        process.exit(1)
    }

    /** The vendored ingress-nginx manifest beside the compiled code (`<app>/vendor/...`, `<app>/dist/host-agent-main.js`). */
    public static IngressManifestPath(): string
    {
        return join(dirname(fileURLToPath(import.meta.url)), HostAgentMain.Parent, ...KindClusterDriver.IngressManifest.split(HostAgentMain.PathSeparator))
    }

    private static Wire(settings: HostSettings, files: StateFiles, state: HostEnrolmentState, channel: HostChannel, clock: IProtocolClock, logger: ILogger): HostAgentLoop
    {
        const runner = new NodeProcessRunner()
        const store = new PlacementStore(files, logger)
        const driver = new KindClusterDriver(runner, files, HostAgentMain.IngressManifestPath())
        const reconciler = new PlacementReconciler({
            Store: store,
            Driver: driver,
            Ports: new PortAllocator(settings.Ports),
            Engine: new EngineInstaller(runner, files, undefined, settings.AcmeDirectory, settings.HiveChannelUrl, settings.HiveChannelCaFile, settings.HiveChannelUrl === undefined ? undefined : settings.TrustRootFile, settings.HiveImageProxyRegistry),
            Kube: new KubectlHostedKubeFactory(runner),
            Credentials: new ClusterCredentialIssuer(clock),
            Channel: channel,
            SealingKey: state.SealingKey,
            MeshAddress: settings.MeshAddress,
            HiveSlots: settings.HiveSlots,
            Clock: clock,
            Logger: logger,
        })
        const reporter = new CapacityReporter(new DockerMachineProbe(runner, settings.StateDir), store, settings.HiveSlots, HostAgentComponent.Version)
        const tunnel = new HostTunnelClient({ Url: TunnelUrl.Of(state.ChannelUrl), Channel: channel, Driver: driver, AgentVersion: HostAgentComponent.Version, Logger: logger })
        return new HostAgentLoop(channel, reporter, new PlacementPuller(channel, store, reconciler, logger), reconciler, logger, HostAgentLoop.IntervalMs, new HostTunnelPass(store, tunnel))
    }

    private static async TrustRoot(path: string): Promise<SigningPublicKey>
    {
        try
        {
            return SigningPublicKey.FromPem(await readFile(path, HostAgentMain.Utf8))
        }
        catch
        {
            throw new TrustRootUnreadableError()
        }
    }
}
