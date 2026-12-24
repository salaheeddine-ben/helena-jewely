// VAT regime of a web sale (integration spec 10): the sluggy depends on the billing country and on the rate Shopify applied.
// France -> taux-normal; EU with a rate -> tva-<pays>; EU at 0 % -> livraison-intracommunautaire; outside the EU -> export-hors-ue.
// A sluggy unknown to the Jewely instance is NOT refused: it silently falls back to taux-normal. Check them on the instance
// before going live (`npm run test-order` prints the ones it uses).
import type { VatRef } from '../jewely/types.ts';

// ISO code -> slug used by Jewely ("tva-belgique", "tva-allemagne", "tva-espagne" in the spec). To be confirmed on the instance.
export const EU_VAT_SLUGS: Record<string, string> = {
  AT: 'autriche', BE: 'belgique', BG: 'bulgarie', HR: 'croatie', CY: 'chypre', CZ: 'republique-tcheque', DK: 'danemark',
  EE: 'estonie', FI: 'finlande', DE: 'allemagne', GR: 'grece', HU: 'hongrie', IE: 'irlande', IT: 'italie', LV: 'lettonie',
  LT: 'lituanie', LU: 'luxembourg', MT: 'malte', NL: 'pays-bas', PL: 'pologne', PT: 'portugal', RO: 'roumanie',
  SK: 'slovaquie', SI: 'slovenie', ES: 'espagne', SE: 'suede',
};

export interface VatDecision { vat: VatRef; export: boolean }

/** `rate` = tax_lines[].rate of the line (fraction, 0.2 = 20 %), undefined when Shopify sent no tax line. */
export function vatFor(countryCode: string | null | undefined, rate: number | undefined): VatDecision {
  const cc = (countryCode ?? 'FR').toUpperCase();
  if (cc === 'FR' || cc === 'MC') return { vat: { sluggyName: 'taux-normal' }, export: false };
  const slug = EU_VAT_SLUGS[cc];
  if (slug) {
    if (rate && rate > 0) return { vat: { sluggyName: `tva-${slug}`, value: rate }, export: false };
    return { vat: { sluggyName: 'livraison-intracommunautaire', value: 0 }, export: false };
  }
  return { vat: { sluggyName: 'export-hors-ue', value: 0 }, export: true };
}

/** Splits payments (cents) over documents (cents), in order. Whatever is not allocated stays as customer credit in Jewely. */
export function allocatePayments(payments: { id: number; cents: number }[], docTotals: number[]): { id: number; value: number }[][] {
  const left = payments.map((p) => ({ ...p }));
  return docTotals.map((total) => {
    const out: { id: number; value: number }[] = [];
    let need = total;
    for (const p of left) {
      if (need <= 0) break;
      const take = Math.min(p.cents, need);
      if (take > 0) { out.push({ id: p.id, value: take }); p.cents -= take; need -= take; }
    }
    return out;
  });
}
