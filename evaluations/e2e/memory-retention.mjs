export function summarizeMemoryRetention(rows) {
  const opportunities = rows.filter(row => row.type === 'phase_prompt' && row.memoryRetention);
  if (!opportunities.length) return;
  const closes = rows.filter(row => row.type === 'memory_retain');
  const phases = opportunities.map(({ phase, memoryRetention: opportunity }) => {
    const records = closes.filter(row => row.phase === phase).flatMap(row => row.records);
    const decision = records.find(record => record.name === 'memory.opportunity');
    const retention = records.find(record => record.name === 'memory.retain');
    const extractionRows = rows.filter(row => row.phase === phase && row.purpose === 'memory-extraction');
    const requests = extractionRows.filter(row => row.type === 'model_request');
    const responses = extractionRows.filter(row => row.type === 'model_response');
    const settled = responses.filter(row => Number.isSafeInteger(row.amount));
    const estimated = settled.filter(row => row.estimated === true);
    const metered = responses.filter(row => Number.isSafeInteger(row.usage?.inputTokens)
      && Number.isSafeInteger(row.usage?.outputTokens));
    const completeUsage = metered.length === responses.length && metered.length >= requests.length;
    return {
      phase, ...opportunity, proposal: decision?.proposal ?? null, decision: decision?.decision ?? null,
      extraction: retention?.status ?? null, extractionCalls: retention?.extractionCalls ?? 0,
      dispatchedExtractionRequests: requests.length,
      meteredExtractionRequests: metered.length,
      settledExtractionRequests: settled.length,
      estimatedExtractionSettlements: estimated.length,
      extractionInputTokens: completeUsage ? metered.reduce((total, row) => total + row.usage.inputTokens, 0) : null,
      extractionOutputTokens: completeUsage ? metered.reduce((total, row) => total + row.usage.outputTokens, 0) : null,
      extractionReservedNanodollars: requests.reduce((total, row) => total + row.reserve, 0),
      extractionSettledNanodollars: settled.reduce((total, row) => total + row.amount, 0),
      extractionEstimatedNanodollars: estimated.reduce((total, row) => total + row.amount, 0),
      candidates: (retention?.receipts ?? []).reduce((counts, receipt) => {
        counts[receipt.decision] = (counts[receipt.decision] ?? 0) + 1;
        return counts;
      }, {}),
    };
  });
  return { phases };
}
