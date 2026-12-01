import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { ClusterAccess } from '../../cluster/cluster-driver.js'
import { FakeProcessRunner, TempState } from '../../tests/fakes.js'
import { EngineInstaller, EngineTarget } from '../engine-installer.js'

class InstallerFixture
{
    public static readonly Digest = 'sha256:' + 'a'.repeat(64)
    public static readonly Target = new EngineTarget('0.1.0-early.26', InstallerFixture.Digest, 'acme', 'acme-ab2c.hives.pragmatic-tech.ai')
    public static readonly Access = new ClusterAccess('pragmatic-hosted-p1', '/state/clusters/pragmatic-hosted-p1/kubeconfig')

    public static Runner(): FakeProcessRunner
    {
        return new FakeProcessRunner().OnPrefix(['helm', 'pull'], () => FakeProcessRunner.Ok('Pulled: x\nDigest: ' + InstallerFixture.Digest + '\n'))
    }

    public static HelmInstall(runner: FakeProcessRunner): string[]
    {
        return runner.Argvs.find(argv => argv[0] === 'helm' && argv[1] === 'upgrade') as string[]
    }
}

describe('EngineInstaller ACME directory (C5.2)', () =>
{
    const states: TempState[] = []
    after(() => states.forEach(state => state.Dispose()))

    it('passes the ACME directory to the chart, as a string value, only when the host sets one', async () =>
    {
        const state = new TempState()
        states.push(state)
        const staging = 'https://acme-staging-v02.api.letsencrypt.org/directory'
        const withStaging = InstallerFixture.Runner()
        await new EngineInstaller(withStaging, state.Files, undefined, staging).Install(InstallerFixture.Access, InstallerFixture.Target)
        const argv = InstallerFixture.HelmInstall(withStaging)
        const at = argv.indexOf('agent.acmeDirectory=' + staging)
        assert.ok(at > 0 && argv[at - 1] === '--set-string')
        const plain = InstallerFixture.Runner()
        await new EngineInstaller(plain, state.Files).Install(InstallerFixture.Access, InstallerFixture.Target)
        assert.ok(!InstallerFixture.HelmInstall(plain).some(part => part.startsWith('agent.acmeDirectory')), 'unset: the chart default, Lets Encrypt production')
    })
})

describe('EngineInstaller dev platform channel (C5.3)', () =>
{
    const states: TempState[] = []
    after(() => states.forEach(state => state.Dispose()))

    it('points the placed hive at a dev channel URL and its CA file only when the host sets them', async () =>
    {
        const state = new TempState()
        states.push(state)
        const channelUrl = 'https://host.docker.internal:7003'
        const caFile = '/state/dev-channel-ca.pem'
        const trustRootFile = '/state/platform-signing.pub'
        const withDev = InstallerFixture.Runner()
        await new EngineInstaller(withDev, state.Files, undefined, undefined, channelUrl, caFile, trustRootFile).Install(InstallerFixture.Access, InstallerFixture.Target)
        const argv = InstallerFixture.HelmInstall(withDev)
        const urlAt = argv.indexOf('agent.channelUrl=' + channelUrl)
        assert.ok(urlAt > 0 && argv[urlAt - 1] === '--set-string', 'the channel URL is a string value')
        const caAt = argv.indexOf('agent.channelCaCert=' + caFile)
        assert.ok(caAt > 0 && argv[caAt - 1] === '--set-file', 'the CA is set from the file (its content becomes the value)')
        const trustAt = argv.indexOf('agent.trustRoot.publicKey=' + trustRootFile)
        assert.ok(trustAt > 0 && argv[trustAt - 1] === '--set-file', 'the dev platform signing key is pinned from the file')

        const plain = InstallerFixture.Runner()
        await new EngineInstaller(plain, state.Files).Install(InstallerFixture.Access, InstallerFixture.Target)
        assert.ok(!InstallerFixture.HelmInstall(plain).some(part => part.startsWith('agent.channelUrl') || part.startsWith('agent.channelCaCert') || part.startsWith('agent.trustRoot')), 'unset: the chart default channel and trust root (production)')
    })
})
