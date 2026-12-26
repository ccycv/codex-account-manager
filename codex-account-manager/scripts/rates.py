"""Common lookup for the live feed and usage report. OpenCode routes have their own rules."""

def rates_for(table, model):
    if not isinstance(model, str) or not model: return None
    if model in table: return table[model]
    # Dated or decorated IDs (e.g. "claude-opus-5-5[1m]") use their base model's rates.
    for key in sorted(table, key=len, reverse=True):
        if model.startswith(key + '-') or model.startswith(key + '['): return table[key]
    return None
