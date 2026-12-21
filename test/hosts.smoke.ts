import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { Store } from '../src/store.ts';

const root = await realpath(await mkdtemp(join(tmpdir(), 'do-later-hosts-')));
const packageDir = resolve(process.env.DO_LATER_PACKAGE_DIR ?? '.');
const model = 'do-later-fixture';
const requests: { texts: string[] }[] = [];
let held: (() => void) | undefined;
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    if (req.method !== 'POST' || !new URL(req.url).pathname.endsWith('/chat/completions'))
      return Response.json({ data: [] });
    const { messages } = (await req.json()) as { messages: { role: string; content: unknown }[] };
    const texts = messages
      .filter(message => message.role === 'user')
      .map(message =>
        typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
      );
    requests.push({ texts });
    if (texts.at(-1)?.includes('hold-current-turn')) {
      const { promise, resolve } = Promise.withResolvers<void>();
      held = resolve;
      await promise;
    }
    const base = { id: 'do-later-test', object: 'chat.completion.chunk', created: 1, model };
    const chunk = (delta: object, finish_reason: string | null) =>
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    const scheduling =
      texts.at(-1)?.includes('create-schedule-via-tool') && messages.at(-1)?.role === 'user';
    const body = scheduling
      ? chunk(
          {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_do_later_test',
                type: 'function',
                function: {
                  name: 'do_later',
                  arguments: JSON.stringify({
                    kind: 'delay',
                    amount: 30,
                    unit: 'minute',
                    prompt: 'Tool fixture prompt',
                  }),
                },
              },
            ],
          },
          null,
        ) + chunk({}, 'tool_calls')
      : chunk({ role: 'assistant', content: 'fixture-response' }, null) + chunk({}, 'stop');
    return new Response(`${body}data: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
  },
});

// These probes wait for real subprocess, filesystem, and terminal events, not a fake clock.
async function until<T>(
  label: string,
  condition: () => T | Promise<T>,
  output: () => string,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const value = await condition();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`${label}\n${output().slice(-5200)}`);
    await Bun.sleep(20);
  }
}

try {
  for (const runtime of process.argv[2] ? [process.argv[2]] : ['pi', 'omp']) {
    if (runtime !== 'pi' && runtime !== 'omp') throw new Error('Expected pi or omp');
    const home = join(root, runtime);
    const profileDir = join(home, 'agent');
    const cwd = join(home, 'project');
    for (const dir of [profileDir, cwd]) await mkdir(dir, { recursive: true });
    const config = {
      providers: {
        'fixture-openai': {
          baseUrl: `http://127.0.0.1:${server.port}/v1`,
          apiKey: 'fixture-key',
          api: 'openai-completions',
          models: [
            {
              id: model,
              name: model,
              reasoning: false,
              input: ['text'],
              contextWindow: 32_000,
              maxTokens: 1024,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    };
    await writeFile(
      join(profileDir, runtime === 'pi' ? 'models.json' : 'models.yml'),
      JSON.stringify(config),
    );
    if (runtime === 'omp')
      await writeFile(join(profileDir, 'config.yml'), 'tools:\n  approvalMode: always-ask\n');
    const sessionId = randomUUID();
    const store = new Store({ runtime, profileDir });
    const decoder = new TextDecoder();
    const install = process.env.DO_LATER_INSTALL === '1';
    const env = {
      HOME: home,
      PATH: process.env.PATH,
      TERM: 'xterm-256color',
      PI_CODING_AGENT_DIR: profileDir,
      PI_OFFLINE: '1',
      OMP_SKIP_SETUP: '1',
    };
    if (install) {
      const result = Bun.spawnSync(
        runtime === 'omp'
          ? ['omp', 'plugin', 'install', packageDir]
          : ['pi', 'install', packageDir],
        {
          cwd,
          env,
          timeout: 6000,
        },
      );
      assert.equal(result.exitCode, 0, result.stderr.toString() || result.stdout.toString());
    }
    const baseArgs = [
      runtime,
      ...(runtime === 'omp' ? ['--offline'] : []),
      ...(install ? [] : ['--no-extensions', '-e', packageDir]),
      '--provider',
      'fixture-openai',
      '--model',
      model,
    ];
    let output = '';
    function launch(id: string, initial?: string) {
      output = '';
      return Bun.spawn([...baseArgs, '--session-id', id, ...(initial ? [initial] : [])], {
        cwd,
        env,
        terminal: {
          cols: 130,
          rows: 38,
          data(_terminal, bytes) {
            output += decoder.decode(bytes, { stream: true });
          },
        },
      });
    }
    let proc = launch(sessionId);
    const send = (text: string) => proc.terminal?.write(text);
    const check = (label: string, text: string) =>
      until(
        label,
        () => stripVTControlCharacters(output).includes(text),
        () => stripVTControlCharacters(output),
      );
    async function exit() {
      if (proc.exitCode === null) proc.kill('SIGTERM');
      await proc.exited;
      proc.terminal?.close();
    }
    async function command(text: string, response: string) {
      output = '';
      send(`${text}\r`);
      await check(text, response);
    }
    try {
      await check(`${runtime}: terminal ready`, model);
      await until(
        'pi-do-later session initialized',
        () =>
          readdir(join(store.root, 'sessions')).then(
            () => true,
            () => false,
          ),
        () => output,
      );
      await command('/do-later help', 'tomorrow at 9am');
      await command('warm-up-session', 'fixture-response');
      await command('create-schedule-via-tool', 'Save scheduled prompt?');
      output = '';
      send('\x1b');
      await check('cancelled tool turn settled', 'fixture-response');
      assert.equal(
        (await store.read(sessionId)).schedules.length,
        0,
        'a cancelled tool confirmation must not create a schedule',
      );
      await command('create-schedule-via-tool', 'Save scheduled prompt?');
      send('\r');
      const toolSchedule = await until(
        'confirmed schedule tool saved',
        async () =>
          (await store.read(sessionId)).schedules.find(
            schedule => schedule.prompt === 'Tool fixture prompt',
          ),
        () => output,
      );
      assert.equal(toolSchedule.prompt, 'Tool fixture prompt');
      await command(`/do-later delete ${toolSchedule.id}`, 'Delete schedule and history?');
      send('\r');
      await until(
        'confirmed tool schedule removed',
        async () => (await store.read(sessionId)).schedules.length === 0,
        () => output,
      );
      await command('/do-later', 'No schedules');
      send('\x1b');
      // Terminals distinguish a standalone Escape from an Alt-prefixed key via a real timeout.
      await Bun.sleep(120);
      await command(
        '/do-later every day at 09:00 "scheduled fixture prompt"',
        'Save scheduled prompt?',
      );
      send('\r');
      const job = await until(
        'schedule saved',
        async () => (await store.read(sessionId)).schedules[0],
        () => output,
      );
      await command(`/do-later pause ${job.id}`, 'paused');
      await command(`/do-later resume ${job.id}`, 'resumed');
      await command('hold-current-turn', 'hold-current-turn');
      await until(
        'provider holding current turn',
        () => held,
        () => output,
      );
      await command(`/do-later run ${job.id}`, 'Send prompt to this session?');
      send('\r');
      const queued = await until(
        'busy prompt submitted',
        async () =>
          (await store.read(sessionId)).executions.find(
            run => run.status === (runtime === 'pi' ? 'submitting' : 'queued'),
          ),
        () => output,
      );
      assert.equal(
        requests.some(req => req.texts.some(text => text.includes(queued.id))),
        false,
        'follow-up must wait behind the held response',
      );
      held?.();
      held = undefined;
      await until(
        'busy follow-up delivered',
        async () =>
          (await store.read(sessionId)).executions.some(
            run => run.id === queued.id && run.status === 'delivered',
          ),
        () => output,
      );
      await until(
        'provider received follow-up as user message',
        () => requests.some(req => req.texts.some(text => text.includes(queued.id))),
        () => output,
      );
      if (install) {
        await check('scheduled agent reply finished', 'fixture-response');
        await command(runtime === 'pi' ? '/reload' : '/reload keep', 'Reloaded');
        await command('/do-later list', 'scheduled fixture prompt');
        assert.equal(
          (await store.read(sessionId)).executions.length,
          1,
          'reload must not repeat the delivered turn',
        );
      }
      await exit();
      await store.update(sessionId, doc => {
        const next = doc.schedules.find(saved => saved.id === job.id);
        assert.ok(next);
        next.nextRunAt = Date.now() - 1000;
        return { changed: true, value: undefined };
      });
      proc = launch(randomUUID(), 'new target warm-up');
      await check('different session opened', 'fixture-response');
      await command('/do-later list', 'Pending: open original session');
      assert.equal((await store.read(sessionId)).executions.length, 1);
      await exit();
      proc = launch(sessionId, 'resume-session-priority');
      const catchup = await until(
        'original session catch-up delivered',
        async () =>
          (await store.read(sessionId)).executions.find(
            run => run.trigger === 'automatic' && run.status === 'delivered',
          ),
        () => output,
      );
      await until(
        'provider received catch-up as user message',
        () => requests.some(req => req.texts.some(text => text.includes(catchup.id))),
        () => output,
      );
      const initialIndex = requests.findIndex(req =>
        req.texts.at(-1)?.includes('resume-session-priority'),
      );
      const scheduledIndex = requests.findIndex(req => req.texts.at(-1)?.includes(catchup.id));
      assert.ok(
        initialIndex >= 0 && scheduledIndex > initialIndex,
        'startup prompt must enter before scheduled work',
      );
      if (runtime === 'omp' && install) {
        await command('/extensions', 'Extension Control Center');
        send('do-later-omp');
        await check('OMP module selected', 'Search: do-later-omp');
        send(' ');
        await until(
          'OMP persisted live disable',
          async () =>
            (await readFile(join(profileDir, 'config.yml'), 'utf8').catch(() => '')).includes(
              'extension-module:do-later-omp',
            ),
          () => output,
        );
        send('\x03');
        await store.update(sessionId, doc => {
          const next = doc.schedules.find(saved => saved.id === job.id);
          assert.ok(next);
          next.nextRunAt = Date.now() - 1000;
          return { changed: true, value: undefined };
        });
        // Let the filesystem notification and scheduler wake while the host is still disabled.
        await Bun.sleep(300);
        assert.equal(
          (await store.read(sessionId)).executions.length,
          2,
          'disabled OMP extension sent or claimed work',
        );
        await command('/extensions', 'Extension Control Center');
        send('do-later-omp');
        await check('disabled OMP module selected', 'Search: do-later-omp');
        send(' ');
        await until(
          'OMP persisted live enable',
          async () =>
            !(await readFile(join(profileDir, 'config.yml'), 'utf8')).includes(
              'extension-module:do-later-omp',
            ),
          () => output,
        );
        send('\x03');
        await command('re-enabled-session', 'fixture-response');
        await until(
          're-enabled OMP delivery',
          async () =>
            (await store.read(sessionId)).executions.filter(run => run.status === 'delivered')
              .length === 3,
          () => output,
        );
        console.log(
          'omp: installed plugin stopped dispatch on live disable and resumed after re-enable',
        );
      }
      await command(`/do-later delete ${job.id}`, 'Delete schedule and history?');
      send('\r');
      await until(
        'schedule deleted',
        async () => (await store.read(sessionId)).schedules.length === 0,
        () => output,
      );
      console.log(
        `${runtime}: confirmed manager, create/pause/resume/run/delete, busy user-message delivery, restart and original-session catch-up`,
      );
    } finally {
      held?.();
      held = undefined;
      await exit();
    }
  }
} finally {
  server.stop(true);
  await rm(root, { recursive: true, force: true });
}
