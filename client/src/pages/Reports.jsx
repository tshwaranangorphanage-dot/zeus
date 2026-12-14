import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, downloadDailyClientsCsv } from '../api';
import { channelOf } from '../channels';

const RANGES = [7, 14, 30, 90];

function dayLabel(day, { weekday = false } = {}) {
  if (!day) return '—';
  const date = new Date(`${day}T00:00:00`);
  return date.toLocaleDateString(
    [],
    weekday ? { weekday: 'short', day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short' }
  );
}

function StatCard({ label, value, note, accent = false }) {
  return (
    <div className={`rounded-xl border p-4 shadow-sm ${accent ? 'border-lemon bg-white' : 'border-slate-200 bg-white'}`}>
      <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">{label}</p>
      <p className="mt-1 truncate text-2xl font-bold text-slate-800">{value}</p>
      <p className="mt-0.5 truncate text-xs text-slate-500">{note}</p>
    </div>
  );
}

export default function Reports() {
  const [days, setDays] = useState(14);
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [err, setErr] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setErr('');
    try {
      const { report: data } = await api.dailyClientReport({ days });
      setReport(data);
    } catch (e) {
      setErr(e.message || 'Could not load the report');
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => {
    load();
  }, [load]);

  const rows = useMemo(() => (report ? [...report.daily].reverse() : []), [report]);
  const maxDaily = useMemo(
    () => (report ? Math.max(1, ...report.daily.map((row) => row.total)) : 1),
    [report]
  );

  async function exportCsv() {
    setExporting(true);
    setErr('');
    try {
      await downloadDailyClientsCsv({ days, tzOffset: -new Date().getTimezoneOffset() });
    } catch (e) {
      setErr(e.message || 'Export failed');
    } finally {
      setExporting(false);
    }
  }

  const top = report?.channels.find((channel) => channel.channel === report.top_channel);
  const average = report && report.days ? report.total / report.days : 0;

  return (
    <div className="h-full overflow-y-auto bg-sky-50 p-4 sm:p-6">
      <div className="mx-auto max-w-5xl space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="bg-gradient-to-br from-brand to-lemon bg-clip-text text-2xl font-bold text-transparent">
              Daily Client Report
            </h1>
            <p className="mt-1 text-sm text-slate-500">
              New clients per channel, counted from each customer&apos;s first message. Owner-only summary.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-xs font-medium text-slate-500">
              Period
              <select
                value={days}
                onChange={(e) => setDays(Number(e.target.value))}
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm font-medium text-slate-700 outline-none focus:border-lemon"
              >
                {RANGES.map((value) => (
                  <option key={value} value={value}>
                    Last {value} days
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              onClick={load}
              disabled={loading}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-600 transition hover:bg-slate-50 disabled:opacity-50"
            >
              {loading ? 'Loading…' : 'Refresh'}
            </button>
            <button
              type="button"
              onClick={exportCsv}
              disabled={!report || exporting}
              className="rounded-lg bg-brand px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-brand/90 disabled:opacity-50"
            >
              {exporting ? 'Exporting…' : 'Export CSV'}
            </button>
          </div>
        </div>

        {err ? (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{err}</div>
        ) : null}

        {!report ? (
          <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
            {loading ? 'Loading report…' : 'No report data yet.'}
          </div>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <StatCard
                label={`Last ${report.days} days`}
                value={report.total}
                note={`${dayLabel(report.from)} → ${dayLabel(report.to)}`}
                accent
              />
              <StatCard label="Today" value={report.today} note={dayLabel(report.to, { weekday: true })} />
              <StatCard
                label="Top channel"
                value={top ? channelOf(top.channel).label : '—'}
                note={top ? `${top.total} clients` : 'No clients yet'}
              />
              <StatCard label="Daily average" value={average.toFixed(1)} note="clients per day" />
            </div>

            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {report.channels.map((channel) => {
                const info = channelOf(channel.channel);
                return (
                  <div key={channel.channel} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                    <div className="flex items-center gap-2">
                      <span
                        className="h-2.5 w-2.5 rounded-full"
                        style={{ backgroundColor: info.color }}
                        aria-hidden="true"
                      />
                      <p className="text-sm font-semibold text-slate-700">{info.label}</p>
                    </div>
                    <div className="mt-2 flex items-end justify-between gap-2">
                      <p className="text-2xl font-bold text-slate-800">{channel.total}</p>
                      <p className="text-xs text-slate-500">
                        today <span className="font-semibold text-slate-700">{channel.today}</span>
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>

            {report.total === 0 ? (
              <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-500">
                No new clients in this period.
              </div>
            ) : null}

            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-slate-800">Daily trend</h2>
                <p className="text-xs text-slate-400">Total new clients per day</p>
              </div>
              <div className="mt-3 flex h-28 items-end gap-1">
                {report.daily.map((row) => (
                  <div
                    key={row.day}
                    className="group relative flex h-full flex-1 items-end"
                    title={`${dayLabel(row.day, { weekday: true })}: ${row.total} client${row.total === 1 ? '' : 's'}`}
                  >
                    <div
                      className={`w-full rounded-t transition ${
                        row.total ? 'bg-brand/70 group-hover:bg-brand' : 'bg-slate-100'
                      }`}
                      style={{ height: row.total ? `${Math.max(6, (row.total / maxDaily) * 100)}%` : '2px' }}
                    />
                  </div>
                ))}
              </div>
              <div className="mt-1 flex justify-between text-[10px] text-slate-400">
                <span>{dayLabel(report.from)}</span>
                <span>{dayLabel(report.to)}</span>
              </div>
            </div>

            <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
                <h2 className="text-sm font-bold text-slate-800">Channel breakdown</h2>
                <p className="text-xs text-slate-400">Newest first</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[540px] text-sm">
                  <thead className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="px-4 py-2.5 text-left font-semibold">Date</th>
                      {report.channels.map((channel) => (
                        <th key={channel.channel} className="px-3 py-2.5 text-right font-semibold">
                          {channelOf(channel.channel).label}
                        </th>
                      ))}
                      <th className="px-4 py-2.5 text-right font-semibold">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {rows.map((row, index) => (
                      <tr key={row.day} className={index === 0 ? 'bg-lemon-soft/60' : 'hover:bg-slate-50'}>
                        <td className="whitespace-nowrap px-4 py-2.5 font-medium text-slate-700">
                          {dayLabel(row.day, { weekday: true })}
                          {index === 0 ? (
                            <span className="ml-2 rounded-full bg-brand-soft px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-brand">
                              Today
                            </span>
                          ) : null}
                        </td>
                        {report.channels.map((channel) => {
                          const value = row.by_channel[channel.channel] || 0;
                          return (
                            <td
                              key={channel.channel}
                              className={`px-3 py-2.5 text-right tabular-nums ${
                                value ? 'text-slate-700' : 'text-slate-300'
                              }`}
                            >
                              {value}
                            </td>
                          );
                        })}
                        <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-slate-800">{row.total}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-slate-50 font-semibold text-slate-800">
                    <tr>
                      <td className="px-4 py-2.5">Total</td>
                      {report.channels.map((channel) => (
                        <td key={channel.channel} className="px-3 py-2.5 text-right tabular-nums">
                          {channel.total}
                        </td>
                      ))}
                      <td className="px-4 py-2.5 text-right tabular-nums">{report.total}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>

            <p className="pb-2 text-xs text-slate-400">
              A client is counted on the day of their first customer message. Deleted chats are excluded; chats
              imported with &quot;Old chats sync&quot; use their oldest imported message.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
