import { AgentChannelUnavailableError, MessageKind } from '@pragmatic-tech-ai/pragmatic-hive-protocol'
import type { ILogger, LogFields } from '@pragmatic-tech-ai/pragmatic-observability'
import type { HostChannel } from './channel/host-channel.js'
import type { PlacementPuller } from './placement/placement-puller.js'
import type { PlacementReconciler } from './placement/placement-reconciler.js'
import type { CapacityReporter } from './report/capacity-reporter.js'

/** Runs one pass of work again and again, never two at once: the next pass starts `intervalMs` after one ended. */
export class RepeatingTask
{
    private stopped = false
    private timer: NodeJS.Timeout | undefined

    public constructor(private readonly intervalMs: number, private readonly pass: () => Promise<void>)
    {
    }

    public Start(): void
    {
        void this.Run()
    }

    public Stop(): void
    {
        this.stopped = true
        if (this.timer !== undefined)
        {
            clearTimeout(this.timer)
        }
    }

    private async Run(): Promise<void>
    {
        if (this.stopped)
        {
            return
        }
        await this.pass()
        if (!this.stopped)
        {
            this.timer = setTimeout(() => void this.Run(), this.intervalMs)
        }
    }
}

/**
 * The enrolled host's two loops (C5.1): the capacity report every 30 s on its own (so a placement that takes minutes
 * never makes the host look stale: the scheduler takes hosts reported within 2 min), and the placement work every
 * 30 s: pull, start the placements' runs (in the background), send the pending results, rotate due credentials, refresh the
 * hive names' tunnel (C5.2). A
 * failing stage is logged by its message and the others still run.
 */
export class HostAgentLoop
{
    public static readonly IntervalMs = 30_000
    private static readonly ReportFailed = 'capacity report failed'
    private static readonly PullFailed = 'placement pull failed'
    private static readonly ReconcileFailed = 'placement reconcile failed'
    private static readonly ResultsFailed = 'placement results failed'
    private static readonly RotationFailed = 'credential rotation failed'
    private static readonly TunnelFailed = 'tunnel refresh failed'
    private static readonly ErrorKey = 'error'
    /** The agent channel's refusal fields, so a refused exchange is diagnosable (401 not-verified vs 503 unavailable
     * vs 403 invalid-code) instead of an opaque "refused the message". Named to clear the logger's `code` deny-list. */
    private static readonly StatusKey = 'httpStatus'
    private static readonly CodeKey = 'refusalCode'
    private static readonly Unknown = 'unknown error'
    private readonly reportTask: RepeatingTask
    private readonly workTask: RepeatingTask

    public constructor(
        private readonly channel: HostChannel,
        private readonly reporter: CapacityReporter,
        private readonly puller: PlacementPuller,
        private readonly reconciler: PlacementReconciler,
        private readonly logger: ILogger,
        intervalMs: number = HostAgentLoop.IntervalMs,
        /** The hive names' tunnel (C5.2): refreshed from the placements on each pass of the work. */
        private readonly tunnel?: { Refresh(): Promise<void>, Stop(): void })
    {
        this.reportTask = new RepeatingTask(intervalMs, () => this.ReportOnce())
        this.workTask = new RepeatingTask(intervalMs, () => this.WorkOnce())
    }

    public Start(): void
    {
        this.reportTask.Start()
        this.workTask.Start()
    }

    public Stop(): void
    {
        this.reportTask.Stop()
        this.workTask.Stop()
        this.tunnel?.Stop()
    }

    public async ReportOnce(): Promise<void>
    {
        await this.Guard(HostAgentLoop.ReportFailed, async () => this.channel.Notify(MessageKind.HostReport, await this.reporter.Report()))
    }

    public async WorkOnce(): Promise<void>
    {
        const H = HostAgentLoop
        await this.Guard(H.PullFailed, async () => { await this.puller.Pull() })
        // The runs go on in the background (one per placement): a slow install never holds up another placement's
        // removal, the results or the rotations; a placement still running is taken up again on a later pass.
        await this.Guard(H.ReconcileFailed, () => this.reconciler.Kick())
        await this.Guard(H.ResultsFailed, () => this.reconciler.SendResults())
        await this.Guard(H.RotationFailed, () => this.reconciler.RotateCredentials())
        await this.Guard(H.TunnelFailed, async () => { await this.tunnel?.Refresh() })
    }

    private async Guard(failed: string, stage: () => Promise<void>): Promise<void>
    {
        try
        {
            await stage()
        }
        catch (error)
        {
            this.logger.Error(failed, HostAgentLoop.ErrorFields(error))
        }
    }

    /**
     * The log fields for a failed stage: its message, plus — when the agent channel refused the exchange — the HTTP
     * status and the refusal code the platform named. Without them a refusal logs only "The agent channel refused the
     * message." and is indistinguishable (identity not-verified vs the edge-console link unavailable vs an invalid
     * enrolment code), which left the Dec-2026 staff-hive channel outage undiagnosable after the logs rolled.
     */
    private static ErrorFields(error: unknown): LogFields
    {
        const H = HostAgentLoop
        const fields: LogFields = { [H.ErrorKey]: error instanceof Error ? error.message : H.Unknown }
        if (error instanceof AgentChannelUnavailableError)
        {
            if (error.Status !== null)
            {
                fields[H.StatusKey] = error.Status
            }
            if (error.Code !== null)
            {
                fields[H.CodeKey] = error.Code
            }
        }
        return fields
    }
}
