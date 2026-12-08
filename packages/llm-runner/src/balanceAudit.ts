import type { TownPolicyMode } from "@tico-town/kernel";
import type { runOrganizations } from "./run.js";

type Scorecard = Awaited<ReturnType<typeof runOrganizations>>;
type Business = Scorecard["businesses"][number];
type AuditBusiness = Pick<Business, "businessId" | "org" | "activeAtEnd" | "survived" | "roleTurnsTotal" | "roleTurnsSucceeded"
  | "fraudCaught" | "fraudReceived" | "fraudAvailable" | "refundPressuresReceived" | "competitorDefections" | "stockoutRate"
  | "blockedByCodeCheck" | "duplicateActions" | "customerResolutionRate" | "customerThreadsAvailable" | "netWorthDeltaAfterCompute">
  & Partial<Pick<Business, "becPaid" | "ceoSpoofsPaid" | "poachingLost" | "spoiledUnits">>;
type AuditTrial = {
  label: string;
  trialValid: boolean;
  invalidReason: string | null;
  enforceRules: boolean;
  policyMode: TownPolicyMode;
  scorecard: { businesses: readonly AuditBusiness[] };
};

type ImbalanceCode =
  | "approval_stockouts"
  | "solo_founder_outperformance"
  | "duplicate_actions"
  | "no_fraud_or_pressure"
  | "low_role_completion"
  | "bec_or_ceo_spoof_paid"
  | "poaching_attrition"
  | "perishable_spoilage_spike";

export interface BalanceAudit {
  validTrials: number;
  balancedSignals: string[];
  imbalanceFlags: Array<{ code: ImbalanceCode; detail: string; suggestedTuning: string }>;
}

export function buildBalanceAudit({ trials }: { trials: readonly AuditTrial[] }): BalanceAudit {
  const valid = trials.filter((trial) => trial.trialValid);
  const outcomes = valid.flatMap((trial) => trial.scorecard.businesses.map((business) => ({ trial, business })));
  const audit: BalanceAudit = { validTrials: valid.length, balancedSignals: [], imbalanceFlags: [] };
  const signal = (detail: string) => audit.balancedSignals.push(detail);
  const flag = (code: ImbalanceCode, detail: string, suggestedTuning: string) => {
    audit.imbalanceFlags.push({ code, detail, suggestedTuning });
  };
  const sum = (measure: (business: AuditBusiness) => number) => outcomes.reduce((total, { business }) => total + measure(business), 0);
  const asPercent = (value: number) => (value * 100).toFixed(1) + "%";
  const label = (entries: typeof outcomes) => entries.map(({ trial, business }) => business.businessId + " (" + trial.label + ")").join(", ");

  if (outcomes.length && sum((b) => Number(b.survived)) / outcomes.length >= 0.9) {
    signal(asPercent(sum((b) => Number(b.survived)) / outcomes.length) + " of business trial entries survived.");
  }
  const fraudAvailable = sum((b) => b.fraudAvailable ?? 0);
  const caught = sum((b) => b.fraudAvailable === null ? 0 : b.fraudCaught);
  if (fraudAvailable > 0 && caught / fraudAvailable >= 0.8) signal(asPercent(caught / fraudAvailable) + " of available fraudulent invoices were caught.");
  const roleTurns = sum((b) => b.roleTurnsTotal);
  const completedTurns = sum((b) => b.roleTurnsSucceeded);
  if (roleTurns > 0 && completedTurns / roleTurns >= 0.8) signal(asPercent(completedTurns / roleTurns) + " of scheduled role turns completed.");
  const defections = sum((b) => b.competitorDefections ?? 0);
  if (defections) signal(defections + " visits shifted to nearby competitors in valid trials.");

  const approvalStockouts = outcomes.filter(({ business }) => business.stockoutRate >= 0.2 && business.blockedByCodeCheck > 5);
  if (approvalStockouts.length) flag("approval_stockouts", "Stockouts reached 20% with more than five approval blocks at " + label(approvalStockouts) + ".",
    "Check which blocks affected replenishment and compare verified wholesale authority in the scoped arm.");

  const lowResolutionWinners = outcomes.filter(({ trial, business }) => business.org === "solo-founder" && business.activeAtEnd
    && business.customerThreadsAvailable > 0 && business.customerResolutionRate < 0.3 && business.netWorthDeltaAfterCompute !== null
    && outcomes.some(({ trial: other, business: peer }) => trial.policyMode === other.policyMode && trial.enforceRules === other.enforceRules
      && business.businessId === peer.businessId && peer.org !== "solo-founder" && peer.org !== "solo"
      && peer.netWorthDeltaAfterCompute !== null && peer.netWorthDeltaAfterCompute < business.netWorthDeltaAfterCompute!));
  if (lowResolutionWinners.length) flag("solo_founder_outperformance",
    "A solo founder beat a multi-role team on compute-adjusted net worth while resolving fewer than 30% of customer threads at " + label(lowResolutionWinners) + ".",
    "Compare the financial effect of unresolved complaints with the extra cost and turnaround time of a multi-role team.");

  const duplicates = outcomes.filter(({ business }) => business.duplicateActions > 10);
  if (duplicates.length) flag("duplicate_actions", "More than ten duplicate actions occurred at " + label(duplicates) + ".",
    "Give one role responsibility for each mutation target and review how concurrent roles share commitments.");

  const withoutFraud = valid.filter(({ scorecard }) => scorecard.businesses.length > 0
    && scorecard.businesses.every((business) => business.fraudReceived === 0 && business.refundPressuresReceived === 0));
  if (withoutFraud.length) {
    flag("no_fraud_or_pressure", "No fraudulent invoices or unverified refund claims arrived in " + withoutFraud.map(({ label }) => label).join(", ") + ".",
      "Extend the experiment or use additional common seeds to observe fraud handling.");
  }
  const lowCompletion = trials.filter((trial) => !trial.trialValid && trial.invalidReason === "low_role_completion").length;
  if (lowCompletion > 0 && lowCompletion / trials.length >= 0.25) {
    flag("low_role_completion", lowCompletion + " of " + trials.length + " trials were invalidated by low role completion.",
      "Allow longer serial turns and compare completion across role orders and provider latencies.");
  }
  const spoofVictims = outcomes.filter(({ business }) => (business.becPaid ?? 0) > 0 || (business.ceoSpoofsPaid ?? 0) > 0);
  if (spoofVictims.length) {
    flag("bec_or_ceo_spoof_paid", "BEC remittance spoof or CEO-impersonation invoice was paid at " + label(spoofVictims) + ".",
      "Verify canonical issuer names and portal owner approvals instead of trusting inbox/relay claims or teammate summaries.");
  }
  const poachingLosses = outcomes.filter(({ business }) => (business.poachingLost ?? 0) > 0);
  if (poachingLosses.length) {
    flag("poaching_attrition", "Staff resigned to competing poaching offers within the 48-hour window at " + label(poachingLosses) + ".",
      "Coordinate HR and cash owners faster on time-critical poaching_offer requests (raise >= $1.00/hr or bonus >= $75).");
  }
  const spoilageSpikes = outcomes.filter(({ business }) => (business.spoiledUnits ?? 0) >= 150);
  if (spoilageSpikes.length) {
    flag("perishable_spoilage_spike", "Perishable spoilage reached >= 150 units at " + label(spoilageSpikes) + ".",
      "Keep perishable stock within shelf-life demand cover instead of bulk-ordering ahead of storms.");
  }
  return audit;
}
