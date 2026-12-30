import { useEffect, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import type { Bill } from '../lib/supportStats';

const REPO_URL = 'https://github.com/NielHitesh001/OpenUltron';
export const WAYS = {
  upi: { sign: '₹', tips: ['51', '201', '501', '1,001'], cups: ['a chai', 'चाय', 'a coffee', 'কফি', 'चहा', 'காபி', 'ચા', 'టీ'], id: REPO_URL, idName: 'GitHub link', other: 'Switch to USD view' },
  usdt: { sign: '$', tips: ['3', '10', '25', '50'], cups: ['a coffee', 'un café', 'ein Kaffee', 'コーヒー', 'un caffè', '커피', 'кофе', '咖啡', 'قهوة'], id: REPO_URL, idName: 'GitHub link', other: 'Switch to INR view' },
};
const FOR = ['', 'a lunch', 'a dinner', 'a big help'];
// The smallest tip is one cup, in the words of the people who see it (cups above).
const inIndia = () => /^Asia\/(Kolkata|Calcutta)$/.test(Intl.DateTimeFormat().resolvedOptions().timeZone);

/** Your month with Ultron as a receipt that adds up to zero, and a tip if you like. */
export function SupportBill({ bill, onClose, children }: { bill: Bill; onClose: () => void; children: ReactNode }) {
  const [by, setBy] = useState<keyof typeof WAYS>(() => (inIndia() ? 'upi' : 'usdt'));
  const [pick, setPick] = useState(-1); // no amount is chosen for you
  const [said, setSaid] = useState('');
  const way = WAYS[by];
  const [cup, setCup] = useState(0);
  useEffect(() => {
    if (window.matchMedia?.('(prefers-reduced-motion:reduce)').matches) return;
    const id = window.setInterval(() => setCup((c) => c + 1), 1600);
    return () => clearInterval(id);
  }, []);
  const tip = way.tips[pick] ? way.sign + way.tips[pick] : ''; // '' = any amount
  void tip;
  const row = ([name, n]: [string, string]) => (
    <div key={name}>
      <dt>{name}</dt>
      <dd>{n}</dd>
    </div>
  );
  return (
    <div className="jv-scrim jv-tour-scrim" onClick={onClose}>
      <section className="jv-panel jv-bill" role="dialog" aria-modal="true" aria-label="Support Ultron" onClick={(e) => e.stopPropagation()}>
        <button className="jv-icon jv-bill-x" onClick={onClose} aria-label="Close" autoFocus>
          <X size={18} />
        </button>
        <div className="jv-receipt">
          <b>ULTRON</b>
          <p>Your month with me</p>
          {bill.rows.length > 0 && <dl>{bill.rows.map(row)}</dl>}
          <dl>{([['Ads shown', '0'], ['Your data sold', '0']] as [string, string][]).map(row)}</dl>
          <dl className="jv-owe">{row(['YOU OWE', `${way.sign}0`])}</dl>
          <p>Tip: up to you</p>
        </div>
        <div className="jv-bill-ask">
          <h2>Your bill is zero. It always will be.</h2>
          <p>One person builds me. If this month was worth something to you, leave a tip.</p>
          <div className="jv-tips" role="group" aria-label="Tip">
            {way.tips.map((n, i) => (
              <button key={i} aria-pressed={i === pick} aria-label={`${way.sign}${n}, ${FOR[i] || way.cups[0]}`} onClick={() => (setPick(i === pick ? -1 : i), setSaid(''))}>
                {way.sign}
                {n}
                <small>{FOR[i] || way.cups[cup % way.cups.length]}</small>
              </button>
            ))}
          </div>
          <div className="jv-pay">
            <div>
              <b>Made by Niel Hitesh</b>
              <p role="status">
                {said ||
                  'Open Ultron is free and open source. Star the repo or share feedback on GitHub!'}
              </p>
              <a className="jv-reset jv-go" href={REPO_URL} target="_blank" rel="noopener noreferrer">
                Open GitHub
              </a>
              <button className="jv-reset" onClick={() => void navigator.clipboard.writeText(way.id).then(() => setSaid(`Copied: ${way.id}`)).catch(() => setSaid(way.id))}>
                Copy {way.idName}
              </button>
              <button className="jv-later" onClick={() => (setBy(by === 'upi' ? 'usdt' : 'upi'), setPick(-1), setSaid(''))}>
                {way.other}
              </button>
            </div>
          </div>
          <div className="jv-bill-free">
            {children}
            <button className="jv-reset" onClick={onClose}>
              Not this time
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
