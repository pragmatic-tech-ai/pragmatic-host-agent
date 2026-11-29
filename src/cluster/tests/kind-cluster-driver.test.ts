import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, describe, it } from 'node:test'
import { ClusterSpec } from '../cluster-driver.js'
import { ApiServerArg, KindClusterConfig } from '../kind-cluster-config.js'
import { IngressAddressUnknownError, KindClusterDriver } from '../kind-cluster-driver.js'
import { ProcessFailedError } from '../../process/process-runner.js'
import { FakeProcessRunner, TempState } from '../../tests/fakes.js'

class KindFixture
{
    public static readonly Manifest = '/workspace/pragmatic-host-agent/vendor/ingress-nginx/deploy.yaml'
    public static readonly Spec = new ClusterSpec('pragmatic-hosted-p1', 16444, '100.64.0.7', 'acme-ab2c')

    public static MarkerPath(state: TempState): string
    {
        return state.Files.Path('clusters', 'pragmatic-hosted-p1', 'created')
    }
}

/** A config overriding the flags with one of its own: the seam stays open to subclasses. */
class IssuerConfig extends KindClusterConfig
{
    public override ApiServerExtraArgs(spec: ClusterSpec): ApiServerArg[]
    {
        return [new ApiServerArg('service-account-issuer', 'https://' + spec.HiveLabel + '.issuer.example')]
    }
}

describe('KindClusterDriver ingress address (C5.2)', () =>
{
    it('asks docker for the node container address on the kind network: argv exactly', async () =>
    {
        const state = new TempState()
        const runner = new FakeProcessRunner().OnPrefix(['docker', 'inspect'], () => FakeProcessRunner.Ok('172.18.0.5 \n'))
        const address = await new KindClusterDriver(runner, state.Files, KindFixture.Manifest).IngressAddressOf('pragmatic-hosted-p1')
        assert.equal(address, '172.18.0.5')
        assert.deepEqual(runner.Argvs, [['docker', 'inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', 'pragmatic-hosted-p1-control-plane']])
        state.Dispose()
    })

    it('a node with no address, or a docker that fails, throws', async () =>
    {
        const state = new TempState()
        const empty = new FakeProcessRunner().OnPrefix(['docker', 'inspect'], () => FakeProcessRunner.Ok('\n'))
        await assert.rejects(new KindClusterDriver(empty, state.Files, KindFixture.Manifest).IngressAddressOf('pragmatic-hosted-p1'), IngressAddressUnknownError)
        const failing = new FakeProcessRunner().OnPrefix(['docker', 'inspect'], () => FakeProcessRunner.Fail('No such object'))
        await assert.rejects(new KindClusterDriver(failing, state.Files, KindFixture.Manifest).IngressAddressOf('pragmatic-hosted-p1'), ProcessFailedError)
        state.Dispose()
    })

    it('the vendored ingress-nginx controller listens on the node at HTTPS host port 443 (what the tunnel connects to)', () =>
    {
        const manifest = readFileSync(new URL('../../../vendor/ingress-nginx/deploy.yaml', import.meta.url), 'utf8')
        assert.match(manifest, /containerPort: 443\s+hostPort: 443/)
    })
})

describe('KindClusterDriver', () =>
{
    const states: TempState[] = []
    after(() => states.forEach(state => state.Dispose()))
    const fresh = (): TempState =>
    {
        const state = new TempState()
        states.push(state)
        return state
    }

    it('creates the cluster, installs the vendored ingress-nginx as the default class and waits for it: argv exactly', async () =>
    {
        const state = fresh()
        const runner = new FakeProcessRunner().OnPrefix(['kind', 'get', 'clusters'], () => FakeProcessRunner.Ok('pragmatic-hive\n'))
        const access = await new KindClusterDriver(runner, state.Files, KindFixture.Manifest).Create(KindFixture.Spec)
        const config = state.Files.Path('clusters', 'pragmatic-hosted-p1', 'kind-config.yaml')
        const kubeconfig = state.Files.Path('clusters', 'pragmatic-hosted-p1', 'kubeconfig')
        assert.equal(access.KubeconfigPath, kubeconfig)
        assert.deepEqual(runner.Argvs, [
            ['kind', 'get', 'clusters'],
            ['kind', 'create', 'cluster', '--name', 'pragmatic-hosted-p1', '--config', config, '--kubeconfig', kubeconfig, '--wait', '5m'],
            ['kubectl', '--kubeconfig', kubeconfig, 'apply', '-f', KindFixture.Manifest],
            ['kubectl', '--kubeconfig', kubeconfig, 'annotate', '--overwrite', 'ingressclass/nginx', 'ingressclass.kubernetes.io/is-default-class=true'],
            ['kubectl', '--kubeconfig', kubeconfig, '--namespace', 'ingress-nginx', 'rollout', 'status', 'deployment/ingress-nginx-controller', '--timeout=300s'],
        ])
        assert.equal(readFileSync(config, 'utf8'), new KindClusterConfig().Render(KindFixture.Spec))
        assert.ok(runner.Commands.every(command => command.Stdin === undefined))
        assert.notEqual(await state.Files.ReadText(KindFixture.MarkerPath(state)), undefined)
    })

    it('a fully built cluster (marker present, a restart) is not created again: its kubeconfig is re-exported and the add-ons re-applied', async () =>
    {
        const state = fresh()
        await state.Files.EnsureDir('clusters', 'pragmatic-hosted-p1')
        await state.Files.WriteText(KindFixture.MarkerPath(state), 'pragmatic-hosted-p1\n')
        const runner = new FakeProcessRunner().OnPrefix(['kind', 'get', 'clusters'], () => FakeProcessRunner.Ok('pragmatic-hive\npragmatic-hosted-p1\n'))
        await new KindClusterDriver(runner, state.Files, KindFixture.Manifest).Create(KindFixture.Spec)
        const kubeconfig = state.Files.Path('clusters', 'pragmatic-hosted-p1', 'kubeconfig')
        assert.deepEqual(runner.Argvs.slice(0, 3), [
            ['kind', 'get', 'clusters'],
            ['kind', 'export', 'kubeconfig', '--name', 'pragmatic-hosted-p1', '--kubeconfig', kubeconfig],
            ['kubectl', '--kubeconfig', kubeconfig, 'apply', '-f', KindFixture.Manifest],
        ])
        assert.ok(!runner.Argvs.some(argv => argv[1] === 'create'))
    })

    it('a registered cluster without the marker is half-built (restart mid-create): it is deleted then recreated, and the marker is written', async () =>
    {
        const state = fresh()
        const runner = new FakeProcessRunner().OnPrefix(['kind', 'get', 'clusters'], () => FakeProcessRunner.Ok('pragmatic-hive\npragmatic-hosted-p1\n'))
        await new KindClusterDriver(runner, state.Files, KindFixture.Manifest).Create(KindFixture.Spec)
        const deleteAt = runner.Argvs.findIndex(argv => argv[1] === 'delete' && argv[2] === 'cluster' && argv[4] === 'pragmatic-hosted-p1')
        const createAt = runner.Argvs.findIndex(argv => argv[1] === 'create' && argv[2] === 'cluster')
        assert.deepEqual(runner.Argvs[deleteAt], ['kind', 'delete', 'cluster', '--name', 'pragmatic-hosted-p1'])
        assert.ok(deleteAt >= 0 && createAt > deleteAt)
        assert.notEqual(await state.Files.ReadText(KindFixture.MarkerPath(state)), undefined)
    })

    it('a failing kind create leaves no marker', async () =>
    {
        const state = fresh()
        const runner = new FakeProcessRunner()
            .OnPrefix(['kind', 'get', 'clusters'], () => FakeProcessRunner.Ok('pragmatic-hive\n'))
            .OnPrefix(['kind', 'create'], () => FakeProcessRunner.Fail('ERROR: failed to create cluster'))
        await assert.rejects(new KindClusterDriver(runner, state.Files, KindFixture.Manifest).Create(KindFixture.Spec))
        assert.equal(await state.Files.ReadText(KindFixture.MarkerPath(state)), undefined)
    })

    it('deletes the cluster and its files; a failing kind is an error naming the program', async () =>
    {
        const state = fresh()
        await state.Files.WriteText(state.Files.Path('clusters', 'pragmatic-hosted-p1', 'kubeconfig'), '{}')
        const runner = new FakeProcessRunner()
        await new KindClusterDriver(runner, state.Files, KindFixture.Manifest).Delete('pragmatic-hosted-p1')
        assert.deepEqual(runner.Argvs, [['kind', 'delete', 'cluster', '--name', 'pragmatic-hosted-p1']])
        assert.equal(await state.Files.ReadText(state.Files.Path('clusters', 'pragmatic-hosted-p1', 'kubeconfig')), undefined)
        const failing = new FakeProcessRunner().OnPrefix(['kind'], () => FakeProcessRunner.Fail('ERROR: failed to create cluster'))
        await assert.rejects(new KindClusterDriver(failing, state.Files, KindFixture.Manifest).Create(KindFixture.Spec),
            (error: unknown) => error instanceof ProcessFailedError && error.Program === 'kind' && error.message.includes('failed to create cluster'))
    })
})

describe('KindClusterConfig', () =>
{
    it('binds the API server on 127.0.0.1:<port>, pins the node image by digest, adds the mesh SAN and the platform issuer flags, and no port mappings', () =>
    {
        const text = new KindClusterConfig().Render(KindFixture.Spec)
        assert.equal(text, [
            'kind: Cluster',
            'apiVersion: kind.x-k8s.io/v1alpha4',
            'name: "pragmatic-hosted-p1"',
            'networking:',
            '  apiServerAddress: "127.0.0.1"',
            '  apiServerPort: 16444',
            'nodes:',
            '  - role: control-plane',
            '    image: "kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5"',
            'kubeadmConfigPatchesJSON6902:',
            '  - group: kubeadm.k8s.io',
            '    version: v1beta4',
            '    kind: ClusterConfiguration',
            '    patch: |',
            '      [{"op":"add","path":"/apiServer/certSANs/-","value":"100.64.0.7"},' +
                '{"op":"add","path":"/apiServer/extraArgs/-","value":{"name":"service-account-issuer","value":"https://agent.pragmatic-tech.ai/hives/acme-ab2c/sa"}},' +
                '{"op":"add","path":"/apiServer/extraArgs/-","value":{"name":"service-account-jwks-uri","value":"https://agent.pragmatic-tech.ai/hives/acme-ab2c/sa/keys"}}]',
            '',
        ].join('\n'))
        assert.ok(!text.includes('extraPortMappings'))
        assert.match(KindClusterConfig.NodeImage, /^kindest\/node:v1\.(3[0-9])\.\d+@sha256:[0-9a-f]{64}$/)
    })

    it('kind clusters are created with the platform issuer', () =>
    {
        assert.deepEqual(new KindClusterConfig().ApiServerExtraArgs(KindFixture.Spec), [
            new ApiServerArg('service-account-issuer', 'https://agent.pragmatic-tech.ai/hives/acme-ab2c/sa'),
            new ApiServerArg('service-account-jwks-uri', 'https://agent.pragmatic-tech.ai/hives/acme-ab2c/sa/keys'),
        ])
        const other = new ClusterSpec('pragmatic-hosted-p2', 16445, '100.64.0.8', 'beta-q7x2')
        assert.equal(new KindClusterConfig().ApiServerExtraArgs(other)[0]?.Value, 'https://agent.pragmatic-tech.ai/hives/beta-q7x2/sa')
    })

    it('appends each API-server flag ApiServerExtraArgs names, in order, after the mesh SAN', () =>
    {
        assert.deepEqual(new IssuerConfig().KubeadmPatch(KindFixture.Spec), [
            { op: 'add', path: '/apiServer/certSANs/-', value: '100.64.0.7' },
            { op: 'add', path: '/apiServer/extraArgs/-', value: { name: 'service-account-issuer', value: 'https://acme-ab2c.issuer.example' } },
        ])
    })
})
