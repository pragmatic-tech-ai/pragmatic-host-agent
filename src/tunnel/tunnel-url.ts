/** The tunnel endpoint of the agent channel the platform named at enrolment. */
export class TunnelUrl
{
    public static readonly Path = '/agent/v2/tunnel'
    private static readonly HttpsPrefix = 'https://'
    private static readonly WssPrefix = 'wss://'
    private static readonly Slash = /\/+$/

    /** `https://agent.pragmatic-tech.ai` becomes `wss://agent.pragmatic-tech.ai/agent/v2/tunnel`. */
    public static Of(channelUrl: string): string
    {
        const U = TunnelUrl
        return U.WssPrefix + channelUrl.slice(U.HttpsPrefix.length).replace(U.Slash, '') + U.Path
    }
}
