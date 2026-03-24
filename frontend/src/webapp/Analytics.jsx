import React, { useState, useEffect, useCallback } from 'react';
import { useToast } from "@/context/ToastContext";
import { TrendingUp, Users, Package, DollarSign, ArrowUp, ArrowDown, Wallet, Filter, Calendar, Clock, AlertTriangle, Target, Percent, Download, RefreshCw } from 'lucide-react';
import {
    BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
    PieChart, Pie, Cell, AreaChart, Area, LineChart, Line, Legend
} from 'recharts';
import * as XLSX from 'xlsx';

const cardStyle = "bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm";
const COLORS = ['#14b8a6', '#3b82f6', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899'];

// ── Date helpers ──────────────────────────────────────────────────────────────

function todayStr() { return new Date().toISOString().split('T')[0]; }
function monthStartStr() {
    const d = new Date(); d.setDate(1);
    return d.toISOString().split('T')[0];
}
function quarterStartStr() {
    const d = new Date();
    const q = Math.floor(d.getMonth() / 3);
    return new Date(d.getFullYear(), q * 3, 1).toISOString().split('T')[0];
}
function yearStartStr() {
    return new Date(new Date().getFullYear(), 0, 1).toISOString().split('T')[0];
}
function prevMonthRange() {
    const d = new Date(); d.setDate(1);
    const end = new Date(d); end.setDate(0); // last day of prev month
    const start = new Date(end); start.setDate(1);
    return {
        start: start.toISOString().split('T')[0],
        end: end.toISOString().split('T')[0],
    };
}

function dateRangeFromPreset(preset) {
    const today = todayStr();
    switch (preset) {
        case 'thisMonth':      return { date_from: monthStartStr(), date_to: today };
        case 'previousMonth':  return prevMonthRange();
        case 'thisQuarter':    return { date_from: quarterStartStr(), date_to: today };
        case 'thisYear':       return { date_from: yearStartStr(), date_to: today };
        case 'all':            return { date_from: '2000-01-01', date_to: today };
        default:               return { date_from: monthStartStr(), date_to: today };
    }
}

// ── Component ──────────────────────────────────────────────────────────────────

export default function Analytics() {
    const { showToast } = useToast();
    const [activeTab, setActiveTab] = useState('members');
    const [datePreset, setDatePreset] = useState('thisMonth');
    const [customFrom, setCustomFrom] = useState(monthStartStr());
    const [customTo, setCustomTo] = useState(todayStr());
    const [brandFilter, setBrandFilter] = useState('all');
    const [loading, setLoading] = useState(false);
    const [data, setData] = useState({
        members: null, revenue: null, protein: null, expenses: null, pending: null
    });

    const getAuthHeaders = () => {
        const token  = localStorage.getItem('eztracker_jwt_access_control_token');
        const dbName = localStorage.getItem('eztracker_jwt_databaseName_control_token');
        return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Database-Name': dbName };
    };

    const getDateParams = useCallback(() => {
        if (datePreset === 'custom') return { date_from: customFrom, date_to: customTo };
        return dateRangeFromPreset(datePreset);
    }, [datePreset, customFrom, customTo]);

    // ── Fetch the active tab's analytics from backend ─────────────────────────
    const fetchTab = useCallback(async (tab) => {
        setLoading(true);
        const h = getAuthHeaders();
        const { date_from, date_to } = getDateParams();
        const qs = new URLSearchParams({ date_from, date_to });
        if (tab === 'protein' && brandFilter !== 'all') qs.set('brand', brandFilter);

        try {
            const endpoints = {
                members:  `/api/analytics/members?${qs}`,
                revenue:  `/api/analytics/revenue?${qs}`,
                expenses: `/api/analytics/expenses?${qs}`,
                pending:  `/api/analytics/pending`,
                protein:  `/api/analytics/protein?${qs}`,
            };
            const res = await fetch(endpoints[tab], { headers: h });
            // 200 with empty data = no data for this period, not an error
            if (res.ok) {
                const json = await res.json();
                setData(prev => ({ ...prev, [tab]: json }));
            } else {
                // 4xx / 5xx = real server error
                showToast(`Failed to load ${tab} analytics (${res.status})`, 'error');
            }
        } catch (e) {
            // Network failure or JSON parse error
            console.error('Analytics tab error', tab, e);
            showToast(`Could not reach the server. Check your connection.`, 'error');
        } finally {
            setLoading(false);
        }
    }, [getDateParams, brandFilter, showToast]);

    // Fetch on tab change or filter change
    useEffect(() => { fetchTab(activeTab); }, [activeTab, datePreset, customFrom, customTo, brandFilter]);

    const handleRefresh = () => { fetchTab(activeTab); };

    // ── Export to Excel: fetch all tabs then export ───────────────────────────
    const exportToExcel = async () => {
        showToast('Preparing export…', 'info');
        const h = getAuthHeaders();
        const { date_from, date_to } = getDateParams();
        const qs = new URLSearchParams({ date_from, date_to });

        try {
            const [mRes, rRes, eRes, pRes, prRes] = await Promise.all([
                fetch(`/api/analytics/members?${qs}`,  { headers: h }),
                fetch(`/api/analytics/revenue?${qs}`,  { headers: h }),
                fetch(`/api/analytics/expenses?${qs}`, { headers: h }),
                fetch(`/api/analytics/pending`,         { headers: h }),
                fetch(`/api/analytics/protein?${qs}`,  { headers: h }),
            ]);

            const wb = XLSX.utils.book_new();
            const addSheet = (data, name) => XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(data), name);

            if (mRes.ok) {
                const m = await mRes.json();
                addSheet(m.statusData || [], 'Member Status');
                addSheet(m.planData   || [], 'Member Plans');
                addSheet(m.monthlyGrowth || [], 'Member Growth');
            }
            if (rRes.ok) {
                const r = await rRes.json();
                addSheet(r.revenueByType    || [], 'Revenue by Type');
                addSheet(r.revenueByPayment || [], 'Revenue by Payment');
                addSheet(r.monthlyRevenue   || [], 'Monthly Revenue');
            }
            if (eRes.ok) {
                const e = await eRes.json();
                addSheet(e.categoryData    || [], 'Expenses by Category');
                addSheet(e.monthlyExpenses || [], 'Monthly Expenses');
            }
            if (pRes.ok) {
                const p = await pRes.json();
                addSheet(p.topDefaulters || [], 'Top Defaulters');
                addSheet(p.agingData     || [], 'Pending Aging');
            }
            if (prRes.ok) {
                const pr = await prRes.json();
                addSheet(pr.brandData    || [], 'Protein Brands');
                addSheet(pr.lowStockItems || [], 'Low Stock');
            }

            XLSX.writeFile(wb, `Analytics_Report_${todayStr()}.xlsx`);
            showToast('Report downloaded successfully', 'success');
        } catch (e) {
            showToast('Export failed', 'error');
        }
    };

    // ── UI helpers ────────────────────────────────────────────────────────────
    const tabs = [
        { id: 'members',  label: 'Members',  icon: <Users  size={14} /> },
        { id: 'revenue',  label: 'Revenue',  icon: <DollarSign size={14} /> },
        { id: 'protein',  label: 'Protein',  icon: <Package size={14} /> },
        { id: 'expenses', label: 'Expenses', icon: <Wallet size={14} /> },
        { id: 'pending',  label: 'Pending',  icon: <Clock  size={14} /> },
    ];

    const PRESETS = [
        { value: 'thisMonth',     label: 'This Month' },
        { value: 'previousMonth', label: 'Prev Month' },
        { value: 'thisQuarter',   label: 'Quarter' },
        { value: 'thisYear',      label: 'This Year' },
        { value: 'all',           label: 'All Time' },
        { value: 'custom',        label: 'Custom' },
    ];

    const Spinner = () => (
        <div className="flex items-center justify-center h-48">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
        </div>
    );

    const EmptyState = () => (
        <div className="flex flex-col items-center justify-center h-48 text-zinc-400">
            <span className="material-symbols-outlined text-4xl mb-2 opacity-40">bar_chart</span>
            <p className="text-sm font-medium">No data for this period</p>
        </div>
    );

    // ── Tab content renderers ──────────────────────────────────────────────────
    const renderMembers = () => {
        const m = data.members;
        if (loading || !m) return <Spinner />;
        if (m.total === 0) return <EmptyState />;
        return (
            <div className="space-y-6">
                {/* KPI Row */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                    {[
                        { label: 'Total Members',   value: m.total,          icon: <Users size={16} /> },
                        { label: 'Active',           value: m.active,         icon: <TrendingUp size={16} />, color: 'text-emerald-500' },
                        { label: 'New This Period',  value: m.newThisMonth,   icon: <ArrowUp size={16} />, color: 'text-blue-500' },
                        { label: 'Retention Rate',   value: `${m.retentionRate}%`, icon: <Percent size={16} />, color: 'text-teal-500' },
                    ].map(k => (
                        <div key={k.label} className={cardStyle}>
                            <div className="flex items-center gap-2 mb-2 text-zinc-400">{k.icon}<span className="text-xs uppercase tracking-wider">{k.label}</span></div>
                            <div className={`text-3xl font-extrabold ${k.color || 'text-zinc-800 dark:text-white'}`}>{k.value}</div>
                        </div>
                    ))}
                </div>
                <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                    {/* Status PieChart */}
                    <div className={cardStyle}>
                        <h4 className="text-sm font-bold uppercase text-zinc-400 mb-4">Status Breakdown</h4>
                        <ResponsiveContainer width="100%" height={200}>
                            <PieChart>
                                <Pie data={m.statusData} cx="50%" cy="50%" outerRadius={70} dataKey="value" label={({ name, value }) => `${name}: ${value}`}>
                                    {m.statusData.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
                                </Pie>
                                <Tooltip />
                            </PieChart>
                        </ResponsiveContainer>
                    </div>
                    {/* Gender PieChart */}
                    <div className={cardStyle}>
                        <h4 className="text-sm font-bold uppercase text-zinc-400 mb-4">Gender Split</h4>
                        <ResponsiveContainer width="100%" height={200}>
                            <PieChart>
                                <Pie data={m.genderData} cx="50%" cy="50%" outerRadius={70} dataKey="value" label={({ name, value }) => `${name}: ${value}`}>
                                    {m.genderData.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
                                </Pie>
                                <Tooltip />
                            </PieChart>
                        </ResponsiveContainer>
                    </div>
                    {/* Age Groups */}
                    <div className={cardStyle}>
                        <h4 className="text-sm font-bold uppercase text-zinc-400 mb-4">Age Groups</h4>
                        <ResponsiveContainer width="100%" height={200}>
                            <BarChart data={m.ageGroups}>
                                <CartesianGrid strokeDasharray="3 3" vertical={false} />
                                <XAxis dataKey="name" fontSize={11} />
                                <YAxis fontSize={11} />
                                <Tooltip />
                                <Bar dataKey="value" fill={COLORS[0]} radius={[4,4,0,0]} />
                            </BarChart>
                        </ResponsiveContainer>
                    </div>
                </div>
                {/* Monthly Growth */}
                <div className={cardStyle}>
                    <h4 className="text-sm font-bold uppercase text-zinc-400 mb-4">Monthly New Members (Last 6 Months)</h4>
                    <ResponsiveContainer width="100%" height={200}>
                        <AreaChart data={m.monthlyGrowth}>
                            <defs>
                                <linearGradient id="mGrad" x1="0" y1="0" x2="0" y2="1">
                                    <stop offset="5%"  stopColor={COLORS[0]} stopOpacity={0.8} />
                                    <stop offset="95%" stopColor={COLORS[0]} stopOpacity={0} />
                                </linearGradient>
                            </defs>
                            <CartesianGrid strokeDasharray="3 3" vertical={false} />
                            <XAxis dataKey="month" fontSize={11} />
                            <YAxis fontSize={11} />
                            <Tooltip />
                            <Area type="monotone" dataKey="members" stroke={COLORS[0]} fill="url(#mGrad)" name="New Members" />
                        </AreaChart>
                    </ResponsiveContainer>
                </div>
                {/* Expiry Alerts */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className={`${cardStyle} flex items-center gap-4`}>
                        <AlertTriangle size={24} className="text-amber-500 shrink-0" />
                        <div>
                            <div className="text-2xl font-extrabold text-amber-500">{m.expiringIn7Days}</div>
                            <div className="text-xs text-zinc-400 uppercase tracking-wider">Expiring in 7 days</div>
                        </div>
                    </div>
                    <div className={`${cardStyle} flex items-center gap-4`}>
                        <Clock size={24} className="text-blue-500 shrink-0" />
                        <div>
                            <div className="text-2xl font-extrabold text-blue-500">{m.expiringIn30Days}</div>
                            <div className="text-xs text-zinc-400 uppercase tracking-wider">Expiring in 30 days</div>
                        </div>
                    </div>
                </div>
            </div>
        );
    };

    const renderRevenue = () => {
        const r = data.revenue;
        if (loading || !r) return <Spinner />;
        if (r.transactionCount === 0) return <EmptyState />;
        const growthPositive = parseFloat(r.revenueGrowth) >= 0;
        return (
            <div className="space-y-6">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                    {[
                        { label: 'Total Revenue',     value: `₹${r.total.toLocaleString()}`,        color: 'text-emerald-500' },
                        { label: 'This Month',        value: `₹${r.thisMonth.toLocaleString()}`,     color: 'text-blue-500' },
                        { label: 'Avg Transaction',   value: `₹${r.avgTransaction.toLocaleString()}`, color: 'text-teal-500' },
                        { label: 'Growth (vs prev)',  value: `${r.revenueGrowth}%`, color: growthPositive ? 'text-emerald-500' : 'text-rose-500' },
                    ].map(k => (
                        <div key={k.label} className={cardStyle}>
                            <div className="text-xs text-zinc-400 uppercase tracking-wider mb-2">{k.label}</div>
                            <div className={`text-2xl font-extrabold ${k.color}`}>{k.value}</div>
                        </div>
                    ))}
                </div>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    <div className={cardStyle}>
                        <h4 className="text-sm font-bold uppercase text-zinc-400 mb-4">Revenue by Type</h4>
                        <ResponsiveContainer width="100%" height={200}>
                            <PieChart>
                                <Pie data={r.revenueByType} cx="50%" cy="50%" outerRadius={70} dataKey="value" label={({ name }) => name}>
                                    {r.revenueByType.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
                                </Pie>
                                <Tooltip formatter={(v) => `₹${v.toLocaleString()}`} />
                            </PieChart>
                        </ResponsiveContainer>
                    </div>
                    <div className={cardStyle}>
                        <h4 className="text-sm font-bold uppercase text-zinc-400 mb-4">Payment Modes</h4>
                        <ResponsiveContainer width="100%" height={200}>
                            <BarChart data={r.revenueByPayment}>
                                <CartesianGrid strokeDasharray="3 3" vertical={false} />
                                <XAxis dataKey="name" fontSize={11} />
                                <YAxis fontSize={11} tickFormatter={(v) => `₹${v}`} />
                                <Tooltip formatter={(v) => `₹${v.toLocaleString()}`} />
                                <Bar dataKey="value" fill={COLORS[1]} radius={[4,4,0,0]} />
                            </BarChart>
                        </ResponsiveContainer>
                    </div>
                </div>
                <div className={cardStyle}>
                    <h4 className="text-sm font-bold uppercase text-zinc-400 mb-4">Monthly Revenue (Last 6 Months)</h4>
                    <ResponsiveContainer width="100%" height={200}>
                        <AreaChart data={r.monthlyRevenue}>
                            <defs>
                                <linearGradient id="rGrad" x1="0" y1="0" x2="0" y2="1">
                                    <stop offset="5%"  stopColor={COLORS[1]} stopOpacity={0.8} />
                                    <stop offset="95%" stopColor={COLORS[1]} stopOpacity={0} />
                                </linearGradient>
                            </defs>
                            <CartesianGrid strokeDasharray="3 3" vertical={false} />
                            <XAxis dataKey="month" fontSize={11} />
                            <YAxis fontSize={11} tickFormatter={(v) => `₹${v}`} />
                            <Tooltip formatter={(v) => `₹${v.toLocaleString()}`} />
                            <Area type="monotone" dataKey="revenue" stroke={COLORS[1]} fill="url(#rGrad)" name="Revenue" />
                        </AreaChart>
                    </ResponsiveContainer>
                </div>
            </div>
        );
    };

    const renderProtein = () => {
        const p = data.protein;
        if (loading || !p) return <Spinner />;
        return (
            <div className="space-y-6">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                    {[
                        { label: 'Total Products',    value: p.totalProducts },
                        { label: 'Stock Value',       value: `₹${p.totalStockValue.toLocaleString()}`, color: 'text-teal-500' },
                        { label: 'Low Stock Items',   value: p.lowStockCount, color: p.lowStockCount > 0 ? 'text-rose-500' : 'text-emerald-500' },
                        { label: 'Avg Margin',        value: `${p.avgMargin.toFixed(1)}%`, color: 'text-blue-500' },
                    ].map(k => (
                        <div key={k.label} className={cardStyle}>
                            <div className="text-xs text-zinc-400 uppercase tracking-wider mb-2">{k.label}</div>
                            <div className={`text-2xl font-extrabold ${k.color || 'text-zinc-800 dark:text-white'}`}>{k.value}</div>
                        </div>
                    ))}
                </div>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    <div className={cardStyle}>
                        <h4 className="text-sm font-bold uppercase text-zinc-400 mb-4">By Brand</h4>
                        {p.brandData.length === 0 ? <EmptyState /> : (
                            <ResponsiveContainer width="100%" height={220}>
                                <BarChart data={p.brandData}>
                                    <CartesianGrid strokeDasharray="3 3" vertical={false} />
                                    <XAxis dataKey="name" fontSize={11} />
                                    <YAxis fontSize={11} />
                                    <Tooltip />
                                    <Bar dataKey="products" fill={COLORS[2]} radius={[4,4,0,0]} name="Products" />
                                </BarChart>
                            </ResponsiveContainer>
                        )}
                    </div>
                    <div className={cardStyle}>
                        <h4 className="text-sm font-bold uppercase text-zinc-400 mb-4">Low Stock Alert</h4>
                        {p.lowStockItems.length === 0
                            ? <p className="text-sm text-emerald-500 font-medium">All stock levels are adequate ✓</p>
                            : (
                                <div className="space-y-3 max-h-52 overflow-y-auto">
                                    {p.lowStockItems.map((item, i) => (
                                        <div key={i} className="flex items-center justify-between py-2 border-b border-zinc-100 dark:border-zinc-800">
                                            <span className="text-sm font-medium text-zinc-700 dark:text-zinc-300">{item.name}</span>
                                            <span className={`text-sm font-bold ${item.quantity === 0 ? 'text-rose-500' : 'text-amber-500'}`}>
                                                {item.quantity} left
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            )
                        }
                    </div>
                </div>
            </div>
        );
    };

    const renderExpenses = () => {
        const e = data.expenses;
        if (loading || !e) return <Spinner />;
        if (e.categoryData.length === 0) return <EmptyState />;
        return (
            <div className="space-y-6">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                    {[
                        { label: 'Total Expenses',  value: `₹${e.total.toLocaleString()}`,     color: 'text-rose-500' },
                        { label: 'This Month',      value: `₹${e.thisMonth.toLocaleString()}`,  color: 'text-amber-500' },
                        { label: 'Net Profit',      value: `₹${e.netProfit.toLocaleString()}`,  color: e.netProfit >= 0 ? 'text-emerald-500' : 'text-rose-500' },
                        { label: 'Profit Margin',   value: `${e.profitMargin}%`,                color: e.profitMargin >= 0 ? 'text-teal-500' : 'text-rose-500' },
                    ].map(k => (
                        <div key={k.label} className={cardStyle}>
                            <div className="text-xs text-zinc-400 uppercase tracking-wider mb-2">{k.label}</div>
                            <div className={`text-2xl font-extrabold ${k.color}`}>{k.value}</div>
                        </div>
                    ))}
                </div>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    <div className={cardStyle}>
                        <h4 className="text-sm font-bold uppercase text-zinc-400 mb-4">By Category</h4>
                        <ResponsiveContainer width="100%" height={220}>
                            <PieChart>
                                <Pie data={e.categoryData} cx="50%" cy="50%" outerRadius={80} dataKey="value" label={({ name }) => name}>
                                    {e.categoryData.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
                                </Pie>
                                <Tooltip formatter={(v) => `₹${v.toLocaleString()}`} />
                            </PieChart>
                        </ResponsiveContainer>
                    </div>
                    <div className={cardStyle}>
                        <h4 className="text-sm font-bold uppercase text-zinc-400 mb-4">Expenses Category Breakdown</h4>
                        <div className="space-y-2 max-h-52 overflow-y-auto">
                            {e.categoryData.sort((a,b) => b.value - a.value).map((cat, i) => {
                                const pct = e.total > 0 ? ((cat.value / e.total) * 100).toFixed(1) : 0;
                                return (
                                    <div key={i} className="flex items-center gap-3">
                                        <span className="w-2 h-2 rounded-full shrink-0" style={{ background: COLORS[i % COLORS.length] }} />
                                        <span className="text-sm flex-1 truncate text-zinc-700 dark:text-zinc-300">{cat.name}</span>
                                        <span className="text-sm font-bold text-zinc-800 dark:text-white">₹{cat.value.toLocaleString()}</span>
                                        <span className="text-xs text-zinc-400 w-10 text-right">{pct}%</span>
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                </div>
                <div className={cardStyle}>
                    <h4 className="text-sm font-bold uppercase text-zinc-400 mb-4">Revenue vs Expenses (Last 6 Months)</h4>
                    <ResponsiveContainer width="100%" height={200}>
                        <AreaChart data={e.monthlyExpenses}>
                            <CartesianGrid strokeDasharray="3 3" vertical={false} />
                            <XAxis dataKey="month" fontSize={11} />
                            <YAxis fontSize={11} tickFormatter={(v) => `₹${v}`} />
                            <Tooltip formatter={(v) => `₹${v.toLocaleString()}`} />
                            <Legend />
                            <Area type="monotone" dataKey="revenue"  stroke="#10b981" fill="#10b98120" name="Revenue" />
                            <Area type="monotone" dataKey="expenses" stroke="#f43f5e" fill="#f43f5e20" name="Expenses" />
                        </AreaChart>
                    </ResponsiveContainer>
                </div>
            </div>
        );
    };

    const renderPending = () => {
        const p = data.pending;
        if (loading || !p) return <Spinner />;
        return (
            <div className="space-y-6">
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
                    {[
                        { label: 'Total Outstanding', value: `₹${p.total.toLocaleString()}`,  color: 'text-rose-500' },
                        { label: 'Total Invoices',    value: p.count,                         color: 'text-amber-500' },
                        { label: 'Overdue',           value: p.overdueCount,                  color: p.overdueCount > 0 ? 'text-rose-600' : 'text-emerald-500' },
                    ].map(k => (
                        <div key={k.label} className={cardStyle}>
                            <div className="text-xs text-zinc-400 uppercase tracking-wider mb-2">{k.label}</div>
                            <div className={`text-2xl font-extrabold ${k.color}`}>{k.value}</div>
                        </div>
                    ))}
                </div>
                {p.total === 0 ? (
                    <div className={`${cardStyle} flex flex-col items-center justify-center py-12 text-emerald-500`}>
                        <span className="material-symbols-outlined text-4xl mb-2">check_circle</span>
                        <p className="font-semibold">No pending balances!</p>
                    </div>
                ) : (
                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                        <div className={cardStyle}>
                            <h4 className="text-sm font-bold uppercase text-zinc-400 mb-4">Aging Buckets</h4>
                            <ResponsiveContainer width="100%" height={220}>
                                <BarChart data={p.agingData}>
                                    <CartesianGrid strokeDasharray="3 3" vertical={false} />
                                    <XAxis dataKey="name" fontSize={11} />
                                    <YAxis fontSize={11} tickFormatter={(v) => `₹${v}`} />
                                    <Tooltip formatter={(v) => `₹${v.toLocaleString()}`} />
                                    <Bar dataKey="amount" fill={COLORS[3]} radius={[4,4,0,0]} name="Outstanding" />
                                </BarChart>
                            </ResponsiveContainer>
                        </div>
                        <div className={cardStyle}>
                            <h4 className="text-sm font-bold uppercase text-zinc-400 mb-4">Top Defaulters</h4>
                            {p.topDefaulters.length === 0
                                ? <EmptyState />
                                : (
                                    <div className="space-y-3 max-h-52 overflow-y-auto">
                                        {p.topDefaulters.map((d, i) => (
                                            <div key={i} className="flex items-center justify-between py-2 border-b border-zinc-100 dark:border-zinc-800">
                                                <div>
                                                    <p className="text-sm font-semibold text-zinc-800 dark:text-white">{d.name}</p>
                                                    <p className="text-xs text-zinc-400">{d.invoices} invoice(s)</p>
                                                </div>
                                                <span className="text-sm font-bold text-rose-500">₹{d.outstanding.toLocaleString()}</span>
                                            </div>
                                        ))}
                                    </div>
                                )
                            }
                        </div>
                    </div>
                )}
            </div>
        );
    };

    const tabRenderers = { members: renderMembers, revenue: renderRevenue, protein: renderProtein, expenses: renderExpenses, pending: renderPending };

    return (
        <div className="space-y-6">
            {/* Header */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                    <h2 className="text-2xl font-extrabold text-zinc-900 dark:text-white">Analytics</h2>
                    <p className="text-sm text-zinc-500 mt-1">Real-time aggregated insights, computed in the database</p>
                </div>
                <div className="flex gap-2 flex-wrap">
                    <button onClick={handleRefresh} className="flex items-center gap-2 px-3 py-2 text-xs font-semibold rounded-lg bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors">
                        <RefreshCw size={14} /> Refresh
                    </button>
                    <button onClick={exportToExcel} className="flex items-center gap-2 px-3 py-2 text-xs font-semibold rounded-lg bg-primary text-white hover:bg-primary/90 transition-colors">
                        <Download size={14} /> Export
                    </button>
                </div>
            </div>

            {/* Date Filter Bar */}
            <div className="flex flex-wrap items-center gap-2">
                <Filter size={14} className="text-zinc-400" />
                {PRESETS.map(p => (
                    <button
                        key={p.value}
                        onClick={() => setDatePreset(p.value)}
                        className={`px-3 py-1.5 text-xs font-semibold rounded-full transition-colors ${datePreset === p.value ? 'bg-primary text-white' : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700'}`}
                    >
                        {p.label}
                    </button>
                ))}
                {datePreset === 'custom' && (
                    <div className="flex items-center gap-2 ml-2">
                        <input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)}
                            className="text-xs border border-zinc-200 dark:border-zinc-700 rounded-lg px-2 py-1 bg-surface-light dark:bg-surface-dark text-zinc-700 dark:text-zinc-300" />
                        <span className="text-zinc-400 text-xs">to</span>
                        <input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)}
                            className="text-xs border border-zinc-200 dark:border-zinc-700 rounded-lg px-2 py-1 bg-surface-light dark:bg-surface-dark text-zinc-700 dark:text-zinc-300" />
                    </div>
                )}
                {activeTab === 'protein' && data.protein?.brandData?.length > 0 && (
                    <select
                        value={brandFilter}
                        onChange={e => setBrandFilter(e.target.value)}
                        className="ml-2 text-xs border border-zinc-200 dark:border-zinc-700 rounded-lg px-2 py-1 bg-surface-light dark:bg-surface-dark text-zinc-700 dark:text-zinc-300"
                    >
                        <option value="all">All Brands</option>
                        {data.protein.brandData.map(b => <option key={b.name} value={b.name}>{b.name}</option>)}
                    </select>
                )}
            </div>

            {/* Tab Bar */}
            <div className="flex gap-1 p-1 bg-zinc-100 dark:bg-zinc-800/60 rounded-xl w-fit">
                {tabs.map(t => (
                    <button
                        key={t.id}
                        onClick={() => setActiveTab(t.id)}
                        className={`flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg transition-all ${activeTab === t.id ? 'bg-white dark:bg-zinc-700 text-primary shadow-sm' : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-white'}`}
                    >
                        {t.icon} {t.label}
                    </button>
                ))}
            </div>

            {/* Tab Content */}
            <div>
                {tabRenderers[activeTab]?.()}
            </div>
        </div>
    );
}
