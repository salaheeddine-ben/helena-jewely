// Monitoring page (/suivi), rendered on the server, no script. It shows no customer data: order numbers, amounts, states.
import type { Config } from './config.ts';
import type { Db, EventRow } from './db.ts';
import { CHECK_EVERY_MS, CHECKS, type CheckName, checkState, checksDown, missedOrders } from './monitor.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const when = (ms: number) => new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(ms);

/** Turns a technical error into: what it means, what to do. */
export function explain(m: string): { cause: string; action: string } {
  if (/Jewely .*HTTP 40[13]/.test(m)) return { cause: 'Jewely refuse le jeton du connecteur (révoqué, expiré ou adresse IP bloquée).', action: 'Demander un nouveau jeton à Jewely et le mettre dans .env.' };
  if (/Jewely .*HTTP 422|Jewely .*HTTP 400/.test(m)) return { cause: 'Jewely refuse les données envoyées.', action: 'Le détail technique dit quel champ pose problème. À corriger dans le connecteur, puis relancer.' };
  if (/Jewely .*HTTP 404/.test(m)) return { cause: 'Un élément demandé n’existe pas dans Jewely.', action: 'Vérifier l’opérateur, le point de vente et le moyen de paiement.' };
  if (/Jewely .*HTTP (429|5\d\d)/.test(m)) return { cause: 'Jewely est surchargé ou en panne.', action: 'Rien à faire : nouvel essai automatique.' };
  if (/no Jewely payment option/.test(m)) return { cause: 'Le moyen de paiement utilisé n’est pas relié à Jewely.', action: 'L’ajouter dans JEWELY_PAYMENT_OPTION_MAP, puis relancer.' };
  if (/is not EUR/.test(m)) return { cause: 'La commande n’est pas en euros.', action: 'À saisir à la main dans Jewely.' };
  if (/Shopify.*(refresh|Reinstall|reinstall|HTTP 40[13])|Access denied/i.test(m)) return { cause: 'Shopify refuse l’accès du connecteur.', action: 'Réinstaller l’app sur la boutique.' };
  if (/Abonnement manquant/.test(m)) return { cause: 'Shopify n’envoie plus certaines commandes au connecteur.', action: 'Relancer setup:webhooks sur le serveur.' };
  if (/jamais reçue/.test(m)) return { cause: 'Une commande payée n’est pas arrivée au connecteur.', action: 'Cliquer sur « Importer » en face de la commande.' };
  if (/fetch failed|timeout|aborted|ECONN|ENOTFOUND|EAI_AGAIN/i.test(m)) return { cause: 'Connexion impossible (réseau ou service coupé).', action: 'Rien à faire : nouvel essai automatique.' };
  return { cause: 'Erreur non répertoriée.', action: 'Voir le détail technique.' };
}

type State = 'ok' | 'warn' | 'error' | 'todo';
const STEPS = [['recue', 'Reçue'], ['client', 'Client'], ['paiement', 'Paiement'], ['commande', 'Commande Jewely'], ['notification', 'Équipe prévenue']] as const;
interface JobRow { id: number; type: string; status: string; attempts: number; run_at: number; last_error: string | null }

export interface OrderView { id: string; name: string; at: number; state: State; label: string; steps: { label: string; state: State; message: string }[]; notes: EventRow[]; error: string | null; job: JobRow | null }

export function orderViews(db: Db, limit = 50): OrderView[] {
  const ids = db.prepare('SELECT order_id AS id, MAX(id) AS last FROM events WHERE order_id IS NOT NULL GROUP BY order_id ORDER BY last DESC LIMIT ?').all(limit) as { id: string }[];
  const jobs = db.prepare(`SELECT id, type, status, attempts, run_at, last_error, payload FROM jobs WHERE type LIKE 'order.%' AND status <> 'done'`).all() as unknown as (JobRow & { payload: string })[];
  const jobOf = new Map<string, JobRow>();
  for (const { payload, ...j } of jobs) {
    try { const p = JSON.parse(payload); const id = String(p.order?.id ?? p.refund?.order_id); if (!jobOf.has(id) || j.last_error) jobOf.set(id, j); } catch { /* skip */ }
  }
  return ids.map(({ id }) => {
    const ev = db.prepare('SELECT * FROM events WHERE order_id = ? ORDER BY id').all(id) as unknown as EventRow[];
    const job = jobOf.get(id) ?? null;
    const error = job?.last_error ?? null;
    const last = (s: string) => ev.findLast((e) => e.step === s);
    const cancelled = last('annulation');
    let blocked = !!error && job?.type === 'order.import';
    const steps = STEPS.map(([key, label]) => {
      const e = last(key);
      if (e) return { label, state: e.level as State, message: e.message };
      if (blocked) { blocked = false; return { label, state: 'error' as State, message: 'Bloqué ici' }; }
      return { label, state: 'todo' as State, message: '' };
    });
    const worst: State = error ? 'error' : steps.some((s) => s.state === 'warn') ? 'warn' : steps.some((s) => s.state === 'todo') && !cancelled ? 'todo' : 'ok';
    const label = error ? (job!.status === 'dead' ? 'Bloquée' : 'En erreur, nouvel essai prévu')
      : cancelled ? 'Annulée' : steps[3].state === 'warn' ? 'À compléter dans Jewely' : worst === 'warn' ? 'Passée, à vérifier' : worst === 'todo' ? 'En cours' : 'Passée';
    return { id, name: ev.findLast((e) => e.order_name)?.order_name ?? id, at: ev[0].at, state: cancelled && !error ? 'warn' : worst, label, steps, error, job, notes: ev.filter((e) => ['annulation', 'remboursement', 'action'].includes(e.step)) };
  });
}

const ICON: Record<State, string> = { ok: '✓', warn: '!', error: '✕', todo: '…' };
const button = (action: string, id: string | number, text: string) =>
  `<form method="post" action="/suivi/${action}"><input type="hidden" name="id" value="${esc(id)}"><button>${esc(text)}</button></form>`;
const errorBox = (m: string) => { const x = explain(m); return `<div class="err"><p><b>${esc(x.cause)}</b></p><p>À faire : ${esc(x.action)}</p><details><summary>Détail technique</summary><code>${esc(m)}</code></details></div>`; };

export function renderDashboard(cfg: Config, db: Db): string {
  const orders = orderViews(db);
  const missed = missedOrders(db);
  const down = checksDown(db);
  const names = Object.keys(CHECKS) as CheckName[];
  const checks = names.map((n) => ({ n, c: checkState(db, n) }));
  const latest = Math.max(0, ...checks.map(({ c }) => c?.at ?? 0));
  const stale = latest > 0 && Date.now() - latest > 3 * CHECK_EVERY_MS;
  const errors = orders.filter((o) => o.state === 'error').length;
  const todo = orders.filter((o) => o.label === 'À compléter dans Jewely').length;
  const problems = errors + down.length + (stale ? 1 : 0);
  const state: State = problems ? 'error' : cfg.dryRun ? 'warn' : 'ok';
  const title = problems ? `${problems} problème${problems > 1 ? 's' : ''} à régler` : cfg.dryRun ? 'Mode simulation : rien n’est envoyé à Jewely' : 'Tout fonctionne';
  const count = (l: string) => orders.filter((o) => o.label === l).length;
  const journal = db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 60').all() as unknown as EventRow[];

  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="60"><title>${problems ? `(${problems}) ` : ''}Suivi Shopify → Jewely</title><style>
:root{--bg:#f5f6f7;--card:#fff;--ink:#17202a;--mute:#5c6873;--line:#dfe3e7;--ok:#15713f;--okb:#e2f3e9;--warn:#8a5200;--warnb:#fdf0d7;--error:#b3261e;--errorb:#fce8e6;--todo:#5c6873;--todob:#eceff1}
@media(prefers-color-scheme:dark){:root{--bg:#12171c;--card:#1b2229;--ink:#e8ecef;--mute:#9fabb5;--line:#2d3740;--ok:#7bd3a0;--okb:#173526;--warn:#f0bd6a;--warnb:#3a2b10;--error:#ff9d94;--errorb:#45201d;--todo:#9fabb5;--todob:#28313a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,sans-serif}main{max-width:980px;margin:0 auto;padding:24px 16px 64px}
h1{font-size:20px;margin:0}h2{font-size:17px;margin:32px 0 10px}p{margin:0}.mute{color:var(--mute);font-size:13.5px}
.banner{padding:18px 20px;border-radius:10px;margin:14px 0}.banner b{font-size:21px;display:block}.ok{color:var(--ok);background:var(--okb)}.warn{color:var(--warn);background:var(--warnb)}.error{color:var(--error);background:var(--errorb)}.todo{color:var(--todo);background:var(--todob)}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin-bottom:10px}.row{display:flex;gap:12px;align-items:flex-start;padding:10px 0;border-top:1px solid var(--line)}.row:first-child{border-top:0}.row>div{flex:1;min-width:0}
.dot{flex:none;width:24px;height:24px;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:13px}.tag{padding:2px 10px;border-radius:20px;font-size:13px;font-weight:600}
.head{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center}.head b{font-size:16px}.head .mute{margin-left:auto}
.steps{list-style:none;display:grid;grid-template-columns:repeat(5,1fr);gap:8px;margin:12px 0 0;padding:0}.steps li{border-radius:8px;padding:8px 10px;font-size:13px;overflow-wrap:anywhere}.steps b{display:block}.steps span{color:var(--ink)}
.err{margin-top:10px;overflow-wrap:anywhere}.err code{font-size:12.5px;white-space:pre-wrap}summary{cursor:pointer;color:var(--mute);font-size:13.5px}form{margin-top:10px}button{font:inherit;font-weight:600;padding:8px 14px;border-radius:8px;border:1px solid var(--line);background:var(--ink);color:var(--card);cursor:pointer}
@media(max-width:700px){.steps{grid-template-columns:1fr}.head .mute{margin-left:0;width:100%}}
</style></head><body><main>
<h1>Suivi des commandes Shopify → Jewely</h1><p class="mute">Helena Joy. Heure de Paris. La page se met à jour toutes les minutes.</p>
<div class="banner ${state}"><b>${esc(title)}</b>${count('Passée')} passée(s), ${todo} à compléter dans Jewely, ${errors} en erreur, ${missed.length} jamais reçue(s)${stale ? '. Les contrôles automatiques ne tournent plus.' : ''}</div>
<h2>Connexions</h2><div class="card">${checks.map(({ n, c }) => {
    const s: State = !c ? 'todo' : c.ok ? 'ok' : c.fails >= 2 ? 'error' : 'warn';
    return `<div class="row"><span class="dot ${s}">${ICON[s]}</span><div><b>${esc(CHECKS[n])}</b>${!c ? '<p class="mute">Pas encore contrôlé</p>' : c.ok ? `<p class="mute">${esc(c.message)}. Dernier contrôle : ${when(c.at)}</p>` : `<p class="mute">Depuis le ${when(c.since)}</p>${errorBox(c.message)}`}</div></div>`;
  }).join('')}</div>
${missed.length ? `<h2>Commandes jamais reçues</h2>${missed.map((m) => `<div class="card"><div class="head"><b>${esc(m.name)}</b><span class="tag error">Jamais reçue</span><span class="mute">${esc(m.total)} €, ${when(Date.parse(m.at))}</span></div>${button('importer', m.id, `Importer ${m.name}`)}</div>`).join('')}` : ''}
<h2>Commandes</h2>${orders.length ? orders.map((o) => `<div class="card"><div class="head"><b>${esc(o.name)}</b><span class="tag ${o.state}">${esc(o.label)}</span><span class="mute">Reçue le ${when(o.at)}</span></div>
<ol class="steps">${o.steps.map((s) => `<li class="${s.state}"><b>${ICON[s.state]} ${esc(s.label)}</b><span>${esc(s.message)}</span></li>`).join('')}</ol>
${o.notes.map((e) => `<p class="mute" style="margin-top:8px">${when(e.at)} : ${esc(e.message)}</p>`).join('')}${o.error ? `${errorBox(o.error)}<p class="mute" style="margin-top:8px">${o.job!.attempts} essai(s).${o.job!.status === 'pending' ? ` Prochain essai : ${when(o.job!.run_at)}.` : ' Plus d’essai automatique : corriger puis relancer.'}</p>${button('relancer', o.job!.id, 'Relancer maintenant')}` : ''}</div>`).join('') : '<div class="card"><p>Aucune commande reçue pour l’instant. La prochaine commande payée apparaîtra ici en quelques secondes.</p></div>'}
<h2>Journal</h2><div class="card">${journal.length ? journal.map((e) => `<div class="row"><span class="dot ${e.level}">${ICON[e.level]}</span><div>${e.order_name ? `<b>${esc(e.order_name)}</b> ` : ''}${esc(e.level === 'error' ? explain(e.message).cause : e.message)}<p class="mute">${when(e.at)}</p></div></div>`).join('') : '<p class="mute">Rien pour l’instant.</p>'}</div>
</main></body></html>`;
}
