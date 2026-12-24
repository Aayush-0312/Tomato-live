import { useState } from 'react';
import { Trash2, Radio, Globe, AlertCircle, ChevronDown, ChevronRight } from 'lucide-react';

function badgeForEntry(entry) {
  if (entry.kind === 'sse') {
    return 'bg-indigo-50 text-indigo-700 border-indigo-200';
  }
  if (entry.kind === 'error' || (entry.status && entry.status >= 400) || entry.status === 0) {
    return 'bg-rose-50 text-rose-700 border-rose-200';
  }
  return 'bg-emerald-50 text-emerald-700 border-emerald-200';
}

export default function ActivityLogTab({ logs, onClear, sseState }) {
  const [filter, setFilter] = useState('all');
  const [expandedId, setExpandedId] = useState(null);

  const filtered = logs.filter((entry) => {
    if (filter === 'all') return true;
    if (filter === 'sse') return entry.kind === 'sse';
    if (filter === 'api') return entry.kind === 'api';
    if (filter === 'errors') {
      return entry.kind === 'error' || (typeof entry.status === 'number' && entry.status >= 400);
    }
    return true;
  });

  const sseCount = logs.filter((l) => l.kind === 'sse').length;
  const errCount = logs.filter((l) => l.kind === 'error' || (l.status && l.status >= 400)).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div>
          <h2 className="text-base font-bold text-slate-900">Real-Time Event &amp; API Log</h2>
          <p className="text-xs text-slate-500">
            Live SSE stream frames (<code className="text-slate-700">snapshot</code>,{' '}
            <code className="text-slate-700">rider_assigned</code>,{' '}
            <code className="text-slate-700">location_update</code>,{' '}
            <code className="text-slate-700">dispatch_alert</code>) and HTTP responses.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold ${
              sseState === 'connected'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                : sseState === 'connecting'
                ? 'border-amber-200 bg-amber-50 text-amber-700'
                : 'border-slate-200 bg-slate-100 text-slate-600'
            }`}
          >
            <Radio className={`h-3 w-3 ${sseState === 'connected' ? 'animate-pulse' : ''}`} />
            SSE: {sseState}
          </span>

          <button
            type="button"
            onClick={onClear}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-600 transition hover:bg-slate-50 hover:text-slate-900"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear Log
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {[
          { id: 'all', label: `All (${logs.length})` },
          { id: 'sse', label: `SSE Events (${sseCount})` },
          { id: 'api', label: 'API Responses' },
          { id: 'errors', label: `Errors (${errCount})` },
        ].map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setFilter(item.id)}
            className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition ${
              filter === item.id
                ? 'bg-slate-900 text-white shadow-sm'
                : 'border border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:text-slate-900'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        {filtered.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">
            No events recorded yet. Place an order or interact with any tab to inspect live SSE &amp; API traffic.
          </div>
        ) : (
          <ul className="divide-y divide-slate-100">
            {filtered.map((entry) => {
              const isOpen = expandedId === entry.id;
              return (
                <li key={entry.id} className="transition hover:bg-slate-50/70">
                  <button
                    type="button"
                    onClick={() => setExpandedId(isOpen ? null : entry.id)}
                    className="flex w-full items-center gap-3 px-4 py-3 text-left"
                  >
                    {isOpen ? (
                      <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
                    ) : (
                      <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />
                    )}

                    <span
                      className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-bold ${badgeForEntry(
                        entry
                      )}`}
                    >
                      {entry.kind === 'sse' ? (
                        <Radio className="h-3 w-3" />
                      ) : entry.kind === 'error' ? (
                        <AlertCircle className="h-3 w-3" />
                      ) : (
                        <Globe className="h-3 w-3" />
                      )}
                      {entry.kind === 'sse' ? 'SSE' : entry.status || 'ERR'}
                    </span>

                    <span className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-slate-800">
                      {entry.title}
                    </span>

                    {typeof entry.latencyMs === 'number' && (
                      <span className="hidden shrink-0 font-mono text-[11px] text-slate-400 sm:inline">
                        {entry.latencyMs}ms
                      </span>
                    )}

                    <span className="shrink-0 font-mono text-[11px] text-slate-500">
                      {entry.time}
                    </span>
                  </button>

                  {isOpen && (
                    <div className="border-t border-slate-100 bg-slate-950 px-4 py-3">
                      <pre className="max-h-64 overflow-auto text-[11px] leading-relaxed text-emerald-300">
                        {JSON.stringify(entry.payload, null, 2)}
                      </pre>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
