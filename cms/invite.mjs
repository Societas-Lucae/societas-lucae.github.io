// First account, or lost access of the only administrator:
//   node invite.mjs <e-mail> <name> [admin|editor] [--print]
// Sends the link by e-mail; --print shows it instead.
import { createAuth } from './lib/auth.mjs';
import { loadConfig } from './lib/config.mjs';
import { openDb } from './lib/db.mjs';
import { createMailer } from './lib/mail.mjs';

const print = process.argv.includes('--print');
const [email, name, role = 'editor'] = process.argv.slice(2).filter((a) => a !== '--print');
if (!email) throw new Error('Usage: node invite.mjs <e-mail> <name> [admin|editor] [--print]');
const config = loadConfig();
const db = openDb(config.data);
const auth = createAuth(db);
const known = auth.users().find((u) => u.email.toLowerCase() === email.toLowerCase());
const {
  user,
  token,
  kind = 'invite',
} = known ? auth.newLink(known.id, 'command line') : auth.invite({ email, name, role }, 'command line');
const link = `${new URL(config.publicUrl).origin}/admin#/${kind === 'invite' ? 'welcome' : 'reset'}/${token}`;
if (print) console.log(link);
else
  console.log(
    (await createMailer(config).sendLink(user, kind, link)) ? 'Link sent.' : 'E-mail is not configured.'
  );
process.exit(0);
