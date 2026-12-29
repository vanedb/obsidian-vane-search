#!/usr/bin/env python3
"""Plot public numeric aggregates: python plot-memory.py results.json figure.svg."""
import json
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

data = json.loads(Path(sys.argv[1]).read_text())
fig, axes = plt.subplots(1, 2, figsize=(12, 4.8), layout='constrained', sharey=True)
for ax, kind, title in zip(axes,
        ['unique-embeddings', 'committed-chunks'],
        ['Completed unique embeddings', 'Committed chunks (whole-file crossings)']):
    for model, color in [('a8m', '#0072B2'), ('a25m', '#D55E00')]:
        method = data['methods'][model]
        rows = [r for r in method['memory_milestones'] if r['kind'] == kind]
        if not rows:
            raise ValueError(f'Missing {model} {kind} milestones')
        xs = [r['completed_at_event'] for r in rows]
        ax.plot(xs, [r['renderer_mib'] for r in rows], marker='o', markersize=3,
                color=color, linewidth=1.5, label=f'{model}: snapshot')
        ax.plot(xs, [r['renderer_interval_peak_mib'] for r in rows],
                color=color, linewidth=1, linestyle='--', alpha=.65,
                label=f'{model}: interval peak')
    ax.set(title=title, xlabel='Actual completed count', ylim=(0, None))
    ax.grid(alpha=.2)
    ax.spines[['top', 'right']].set_visible(False)
    ax.ticklabel_format(axis='x', style='plain')
axes[0].set_ylabel('Sampled renderer RSS (MiB)')
axes[0].legend(fontsize=8, loc='lower right')
fig.suptitle('Bekko in real Obsidian: copied-vault memory checkpoints', fontsize=14)
fig.supxlabel('One fresh index run per model; 192-token inputs / up to 32 overlap. RSS is process memory, not worker-only allocation.\n'
              '250 ms requested sampling; milestone samples have measured delays. File commits can overshoot thresholds. No forced GC.', fontsize=8)
fig.savefig(sys.argv[2])

# Keep generated SVG text clean for source-control whitespace checks.
output = Path(sys.argv[2])
if output.suffix.lower() == ".svg":
    output.write_text("\n".join(line.rstrip() for line in output.read_text().splitlines()) + "\n")
