import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, type Page } from '@playwright/test';
import { makeAdmin } from './admin-helpers';
import { signUpAndVerify, test, uniqueEmail } from './fixtures';

/**
 * Ask AI (N272, N274; ADR 0093, 0094), a tab (N701) under Admin (N763): a chat
 * with the one AI agent the person chose in Settings › AI agents. A stand-in OpenAI-compatible
 * service on this machine plays the agent; Muse's own page is not opened.
 */

interface SeenRequest {
  model: string;
  messages: { role: string; content: string | null; tool_call_id?: string }[];
  tools?: unknown[];
}

let server: Server;
let baseUrl: string;
const seen: SeenRequest[] = [];

test.beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const body = JSON.parse(raw) as SeenRequest;
      seen.push(body);
      const toolResult = body.messages.find((m) => m.role === 'tool');
      const reply = toolResult
        ? {
            role: 'assistant',
            content: `You have ${(JSON.parse(toolResult.content ?? '{}') as { total?: number }).total ?? 0} strategies.`,
          }
        : {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'list_strategies', arguments: '{}' },
              },
            ],
          };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: reply }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

test.afterAll(async () => {
  await new Promise((r) => server.close(r));
});

/** Admin › Ask AI (N701, N763): the sidebar button and side panel are gone. */
async function openPanel(page: Page) {
  await page.goto('/admin');
  await page
    .getByRole('navigation', { name: 'Admin sections' })
    .getByRole('link', { name: 'Ask AI' })
    .click();
  await expect(page).toHaveURL(/\/admin\/ask-ai$/);
  await expect(page.getByRole('button', { name: 'Ask AI' })).toHaveCount(0);
  return page.getByRole('region', { name: /^Ask / });
}

test('chats with the chosen agent under Admin, using the app tools', async ({ page }) => {
  const email = uniqueEmail('askai-chat');
  await signUpAndVerify(page, email);
  await makeAdmin(email);

  // Before an agent is chosen, the tab points to Settings.
  let panel = await openPanel(page);
  await expect(panel.getByRole('link', { name: /Choose your agent/ })).toBeVisible();

  await page.goto('/settings/ai-agents');
  const card = page.locator('#ask-ai');
  // Checked again until the page has hydrated and shows the service's fields.
  await expect(async () => {
    await card.getByRole('radio', { name: /Another AI service/ }).check();
    await expect(card.getByRole('textbox', { name: 'API address' })).toBeVisible({
      timeout: 1000,
    });
  }).toPass();
  await card.getByRole('textbox', { name: 'API key' }).fill('sk-test-key-1234');
  await card.getByRole('textbox', { name: 'API address' }).fill(baseUrl);
  await card.getByRole('textbox', { name: 'Model', exact: true }).fill('test-model');
  await card.getByRole('button', { name: 'Save' }).click();
  await expect(card.getByText('Saved. Ask AI now uses this agent.')).toBeVisible();

  panel = await openPanel(page);
  await expect(panel.getByRole('heading', { name: 'Ask your agent' })).toBeVisible();
  await panel.getByLabel(/Message to/).fill('How many strategies do I have?');
  await panel.getByRole('button', { name: 'Send' }).click();

  await expect(panel.getByText('How many strategies do I have?')).toBeVisible();
  await expect(panel.getByText(/You have \d+ strategies\./)).toBeVisible();
  await expect(panel.getByText('listed strategies')).toBeVisible();

  // The agent got the question and the tools; there is no other screen to send.
  const first = seen[0];
  expect(first?.model).toBe('test-model');
  expect(first?.tools?.length).toBeGreaterThan(5);
  const asked = first?.messages.at(-1)?.content ?? '';
  expect(asked).toContain('How many strategies do I have?');
  expect(asked).not.toContain('<screen>');

  // A follow-up carries the conversation so far.
  await panel.getByLabel(/Message to/).fill('Thanks');
  await panel.getByLabel(/Message to/).press('Enter');
  await expect(panel.getByText('Thanks')).toBeVisible();
  await expect.poll(() => seen.length).toBeGreaterThanOrEqual(4);
  const followUp = seen[2]?.messages.map((m) => m.role);
  expect(followUp?.slice(0, 4)).toEqual(['system', 'user', 'assistant', 'user']);

  // The panel's tool calls show in Activity.
  await page.goto('/settings/ai-agents#activity');
  await expect(page.getByText('Ask AI panel').first()).toBeVisible();

  // New chat starts afresh.
  panel = await openPanel(page);
  await panel.getByRole('button', { name: 'New chat' }).click();
  await expect(panel.getByText('How many strategies do I have?')).toHaveCount(0);
});

/** Stands in for the new tab: keeps the address the panel sends it to. */
async function standInForNewTab(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { sentTo: string[] };
    w.sentTo = [];
    window.open = ((url?: string | URL) => {
      if (url && String(url) !== 'about:blank') w.sentTo.push(String(url));
      return {
        opener: null,
        close: () => undefined,
        location: {
          set href(to: string) {
            w.sentTo.push(to);
          },
        },
      } as unknown as Window;
    }) as typeof window.open;
  });
}

const linkAgents = [
  { name: 'Muse', radio: /^Muse/, origin: 'https://muse.ai', param: 'prompt' },
  { name: 'Claude', radio: /my claude\.ai plan/, origin: 'https://claude.ai', param: 'q' },
];

for (const agent of linkAgents) {
  test(`with ${agent.name} chosen, Ask ${agent.name} opens it with the question filled in`, async ({
    page,
  }) => {
    // The agent's own page is not loaded in tests.
    await standInForNewTab(page);
    const email = uniqueEmail(`askai-${agent.name.toLowerCase()}`);
    await signUpAndVerify(page, email);
    await makeAdmin(email);
    await page.goto('/settings/ai-agents');
    const card = page.locator('#ask-ai');
    await expect(async () => {
      await card.getByRole('radio', { name: agent.radio }).check();
      await expect(card.getByRole('textbox', { name: /API key/ })).toHaveCount(0, {
        timeout: 1000,
      });
    }).toPass();
    await card.getByRole('button', { name: 'Save' }).click();
    await expect(card.getByText('Saved. Ask AI now uses this agent.')).toBeVisible();
    // No key is asked for or kept.
    await expect(card.getByText(/Saved key ending/)).toHaveCount(0);

    const panel = await openPanel(page);
    await expect(panel.getByRole('heading', { name: `Ask ${agent.name}` })).toBeVisible();
    await panel.getByLabel(/Message to/).fill('Which strategy should I test next?');
    await panel.getByRole('button', { name: `Ask ${agent.name}` }).click();
    await expect(panel.getByText(`${agent.name} opened in a new tab`)).toBeVisible();

    const sentTo = await page.evaluate(() => (window as unknown as { sentTo: string[] }).sentTo);
    expect(sentTo).toHaveLength(1);
    const url = new URL(sentTo[0] ?? '');
    expect(url.origin).toBe(agent.origin);
    const prompt = url.searchParams.get(agent.param) ?? '';
    expect(prompt).toContain('Which strategy should I test next?');
    expect(prompt).toContain('What I am looking at in Trading Magician');
  });
}
