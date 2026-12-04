// Side-effect import: installs the GetMailer adapter when GETMAILER_API_KEY is
// set (rules in selectEmailAdapter). Without a key, dev and test keep the
// console adapter from notify.ts; production gets an adapter that refuses
// every send, so a missing key is an error, never silently logged mail.
// Imported once from src/auth.ts so it runs at server boot.

import { setEmailAdapter } from "@/lib/notify";
import { selectEmailAdapter } from "./getmailer";

const adapter = selectEmailAdapter();
if (adapter) setEmailAdapter(adapter);
