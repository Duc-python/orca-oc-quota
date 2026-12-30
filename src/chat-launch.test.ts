import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  buildAgentLaunchArgs,
  buildAgentSendArgs,
  cliWorktreeSelector,
  launchAgentChat,
  parseAgentLaunchOutput,
  parseAgentSendOutput,
  resolveOrcaCli,
  sendAgentMessage
} from './chat-launch'

const FAKE_CLI = `
const fs = require('fs');
const mode = process.env.FAKE_ORCA_MODE || 'structured';
if (process.env.FAKE_ORCA_ARGS) {
  fs.writeFileSync(process.env.FAKE_ORCA_ARGS, JSON.stringify({
    args: process.argv.slice(2),
    electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null
  }));
}
if (mode === 'garbage') {
  process.stdout.write('not json at all');
  process.exit(0);
}
if (mode === 'error') {
  process.stdout.write(JSON.stringify({
    id: 'local', ok: false,
    error: { code: 'action_failed', message: 'Chat UI is disabled for this workspace.' }
  }));
  process.exit(1);
}
if (mode === 'terminal') {
  process.stdout.write(JSON.stringify({
    id: 'local', ok: true,
    result: {
      outcome: { kind: 'terminal', handle: 'term-9' },
      receipt: { detail: 'structured chat unsupported on this host' },
      worktreeId: 'identity:wt-test'
    }
  }));
  process.exit(0);
}
if (mode === 'send-ok') {
  process.stdout.write(JSON.stringify({
    id: 'local', ok: true,
    result: {
      status: 'accepted',
      receipt: { requestId: 'req-1', orcaSessionId: 'orca-123', delivery: 'handed_to_agent' }
    }
  }));
  process.exit(0);
}
if (mode === 'send-refused') {
  process.stdout.write(JSON.stringify({
    id: 'local', ok: true,
    result: { status: 'refused', code: 'refused', message: 'terminal agents are refused' }
  }));
  process.exit(0);
}
if (mode === 'send-error') {
  process.stdout.write(JSON.stringify({
    id: 'local', ok: false,
    error: { code: 'action_failed', message: 'session not found' }
  }));
  process.exit(1);
}
process.stdout.write(JSON.stringify({
  id: 'local', ok: true,
  result: {
    outcome: { kind: 'structured', handle: 'tab-9', sessionId: 'ses-9' },
    receipt: { detail: 'structured chat supported' },
    worktreeId: 'identity:wt-test'
  }
}));
process.exit(0);
`

function installFakeCli(): { dir: string; script: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocp-fake-orca-cli-'))
  const script = path.join(dir, 'fake-orca.cjs')
  fs.writeFileSync(script, FAKE_CLI)
  return {
    dir,
    script,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('sendAgentMessage runs Orca agent send and parses acceptance or refusal', async () => {
  const fake = installFakeCli()
  const argsFile = path.join(fake.dir, 'send-args.json')
  try {
    assert.deepEqual(buildAgentSendArgs('orca-123', 'Continue now'), [
      'agent',
      'send',
      'orca-123',
      'Continue now',
      '--json'
    ])
    const baseEnv = {
      ...process.env,
      OCP_ORCA_CLI: fake.script,
      FAKE_ORCA_ARGS: argsFile,
      ELECTRON_RUN_AS_NODE: '1'
    }
    const result = await sendAgentMessage({
      sessionId: 'orca-123',
      text: 'Continue now',
      env: { ...baseEnv, FAKE_ORCA_MODE: 'send-ok' }
    })
    assert.deepEqual(result, {
      requestId: 'req-1',
      orcaSessionId: 'orca-123',
      delivery: 'handed_to_agent'
    })
    const seen = JSON.parse(fs.readFileSync(argsFile, 'utf8')) as {
      args: string[]
      electronRunAsNode: string | null
    }
    assert.deepEqual(seen.args, ['agent', 'send', 'orca-123', 'Continue now', '--json'])
    assert.equal(seen.electronRunAsNode, null)

    await assert.rejects(
      () =>
        sendAgentMessage({
          sessionId: 'orca-123',
          text: 'Continue now',
          env: { ...baseEnv, FAKE_ORCA_MODE: 'send-refused' }
        }),
      /terminal agents are refused/
    )
    await assert.rejects(
      () =>
        sendAgentMessage({
          sessionId: 'orca-123',
          text: 'Continue now',
          env: { ...baseEnv, FAKE_ORCA_MODE: 'send-error' }
        }),
      /session not found/
    )
    assert.deepEqual(
      parseAgentSendOutput(
        JSON.stringify({ ok: true, result: { status: 'accepted', receipt: {} } })
      ),
      { requestId: '', orcaSessionId: '', delivery: '' }
    )
    assert.throws(() => parseAgentSendOutput('garbage'), /no readable send result/)
  } finally {
    fake.cleanup()
  }
})

test('resolveOrcaCli honours OCP_ORCA_CLI and searches PATH for the orca binary', () => {
  const fake = installFakeCli()
  try {
    const scriptCli = resolveOrcaCli({ OCP_ORCA_CLI: fake.script })
    assert.equal(scriptCli?.command, process.execPath)
    assert.deepEqual(scriptCli?.prefixArgs, [fake.script])
    const exeCli = resolveOrcaCli({
      OCP_ORCA_CLI: process.platform === 'win32' ? 'C:/custom/orca.exe' : '/custom/orca'
    })
    assert.equal(exeCli?.command, process.platform === 'win32' ? 'C:/custom/orca.exe' : '/custom/orca')
    assert.deepEqual(exeCli?.prefixArgs, [])

    const binDir = path.join(fake.dir, 'bin')
    fs.mkdirSync(binDir)
    const name = process.platform === 'win32' ? 'orca.exe' : 'orca'
    const binPath = path.join(binDir, name)
    fs.writeFileSync(binPath, '')
    const fromPath = resolveOrcaCli({ PATH: binDir })
    assert.deepEqual(fromPath, { command: binPath, prefixArgs: [] })
  } finally {
    fake.cleanup()
  }
})

test('CLI selectors leave Orca workspace keys intact and wrap bare ids', () => {
  assert.equal(cliWorktreeSelector('identity:wt2:local:abc'), 'identity:wt2:local:abc')
  assert.equal(cliWorktreeSelector('folder:folder-1'), 'folder:folder-1')
  assert.equal(cliWorktreeSelector('id:repo::path'), 'id:repo::path')
  assert.equal(cliWorktreeSelector('ws-1'), 'id:ws-1')
  assert.equal(cliWorktreeSelector('active'), 'active')
  assert.deepEqual(buildAgentLaunchArgs('opencode', 'identity:wt2:local:abc'), [
    'agent',
    'launch',
    '--agent',
    'opencode',
    '--worktree',
    'identity:wt2:local:abc',
    '--surface',
    'chat',
    '--focus',
    '--json'
  ])
})

test('parseAgentLaunchOutput requires a structured Chat UI outcome', () => {
  const ok = parseAgentLaunchOutput(
    JSON.stringify({
      ok: true,
      result: {
        outcome: { kind: 'structured', handle: 'tab-1', sessionId: 'ses-1' },
        receipt: { detail: 'supported' },
        worktreeId: 'identity:wt'
      }
    })
  )
  assert.deepEqual(ok, {
    sessionId: 'ses-1',
    handle: 'tab-1',
    worktreeId: 'identity:wt',
    detail: 'supported'
  })
  // A JSON payload after noise still parses by its braces.
  assert.equal(
    parseAgentLaunchOutput(
      `hint: starting\n${JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', handle: 'tab-2' } } })}`
    ).sessionId,
    'tab-2'
  )
  assert.throws(
    () =>
      parseAgentLaunchOutput(
        JSON.stringify({
          ok: false,
          error: { code: 'action_failed', message: 'Chat disabled by policy.' }
        })
      ),
    /Chat disabled by policy/
  )
  assert.throws(
    () =>
      parseAgentLaunchOutput(
        JSON.stringify({
          ok: true,
          result: {
            outcome: { kind: 'terminal', handle: 'term-1' },
            receipt: { detail: 'structured chat unsupported here' }
          }
        })
      ),
    /opened a terminal instead of Chat UI: structured chat unsupported here/
  )
  assert.throws(() => parseAgentLaunchOutput('garbage'), /no readable launch result/)
})

test('launchAgentChat runs the Orca CLI with --surface chat and sanitized env', async () => {
  const fake = installFakeCli()
  const argsFile = path.join(fake.dir, 'args.json')
  try {
    const result = await launchAgentChat({
      agent: 'opencode',
      workspaceId: 'identity:wt2:local:abc',
      env: {
        ...process.env,
        OCP_ORCA_CLI: fake.script,
        FAKE_ORCA_ARGS: argsFile,
        ELECTRON_RUN_AS_NODE: '1'
      }
    })
    assert.equal(result.sessionId, 'ses-9')
    assert.equal(result.handle, 'tab-9')
    const seen = JSON.parse(fs.readFileSync(argsFile, 'utf8')) as {
      args: string[]
      electronRunAsNode: string | null
    }
    assert.deepEqual(seen.args, [
      'agent',
      'launch',
      '--agent',
      'opencode',
      '--worktree',
      'identity:wt2:local:abc',
      '--surface',
      'chat',
      '--focus',
      '--json'
    ])
    assert.equal(seen.electronRunAsNode, null)

    // The CLI's error message reaches the panel.
    await assert.rejects(
      () =>
        launchAgentChat({
          agent: 'opencode',
          workspaceId: 'ws-1',
          env: { ...process.env, OCP_ORCA_CLI: fake.script, FAKE_ORCA_MODE: 'error' }
        }),
      /Chat UI is disabled for this workspace/
    )
    // A terminal fallback is reported as an error, never as a successful chat launch.
    await assert.rejects(
      () =>
        launchAgentChat({
          agent: 'opencode',
          workspaceId: 'ws-1',
          env: { ...process.env, OCP_ORCA_CLI: fake.script, FAKE_ORCA_MODE: 'terminal' }
        }),
      /Orca opened a terminal instead of Chat UI: structured chat unsupported on this host/
    )
  } finally {
    fake.cleanup()
  }
})
