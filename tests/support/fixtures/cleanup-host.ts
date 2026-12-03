import { SessionManager, type ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { host } from '../host.ts';

const [root, path] = process.argv.slice(2);
const h = await host({root, sessionManager: SessionManager.open(path)});
const command = h.session.extensionRunner.getCommand('suite')!;
const ctx = h.session.extensionRunner.createContext() as ExtensionCommandContext;
process.send!({ready: true});
process.on('message', async (action: unknown) => {
  try {
    if (action === 'quit') { await h.dispose(); process.disconnect(); return; }
    h.notices.length = 0;
    await command.handler(String(action), ctx);
    process.send!({notices: h.notices});
  } catch (error) { process.send!({error: String(error)}); }
});
