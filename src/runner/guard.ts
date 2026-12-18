export const ALLOW_FLAG = '--allow-model-runs';
export const ALLOW_ENV = 'UGAS_BENCH_ALLOW_MODEL_RUNS';

/** Null when a model-calling run may start, otherwise the refusal message. Both opt-ins are required. */
export function spendGuard(callsModel: boolean, flag: boolean, env: NodeJS.ProcessEnv): string | null {
  if (!callsModel) return null;
  const missing: string[] = [];
  if (!flag) missing.push(`the ${ALLOW_FLAG} flag`);
  if (env[ALLOW_ENV] !== '1') missing.push(`${ALLOW_ENV}=1 in the environment`);
  if (missing.length === 0) return null;
  return `refusing to start: this driver calls a model and costs money. It needs ${missing.join(' and ')}.`;
}
