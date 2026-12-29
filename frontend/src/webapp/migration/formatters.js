export const MAX_FILE_BYTES = 10 * 1024 * 1024;

export const STEPS = [
    {
        key: 'customers',
        num: 1,
        label: 'Customers',
        shortLabel: 'Customers',
        whatContains: 'Customer names, phone numbers, and current balances.',
        acceptedLabel: 'PDF or Excel (.xlsx)',
        accept: '.pdf,.xlsx',
        whereToFind: {
            steps: [
                'Open Khatabook and tap Parties.',
                'Tap View Reports.',
                'Below Customer Reports, tap Customer list pdf.',
                'Save the PDF, for example with Files by Google or Drive.',
            ],
            tip: 'The PDF has the names, phone numbers and balances of all customers.',
        },
    },
    {
        key: 'stock',
        num: 2,
        label: 'Stock',
        shortLabel: 'Stock',
        whatContains: 'Product names, quantities, sale prices, and purchase prices.',
        acceptedLabel: 'Excel (.xlsx)',
        accept: '.xlsx',
        whereToFind: {
            steps: [
                'Open Khatabook and tap More, then Items.',
                'Tap View Reports, then Stock Summary.',
                'Tap PDF, EXCEL and select Download Excel.',
                'Tap Download and save the file.',
            ],
            tip: 'Check the stock quantities in Khatabook before you download the file.',
        },
    },
    {
        key: 'sales',
        num: 3,
        label: 'Sales report',
        shortLabel: 'Sales',
        whatContains: 'Old sales bills, dates, customer names, and sold items.',
        acceptedLabel: 'Excel (.xls or .xlsx)',
        accept: '.xls,.xlsx',
        whereToFind: {
            steps: [
                'Open Khatabook and tap Bills.',
                'Tap View Reports to open the Sales Report.',
                'Tap the report duration and select the dates that include all your bills.',
                'Tap PDF, EXCEL and select Download Excel.',
                'Tap Download and save the file.',
            ],
            tip: 'Select Excel, not PDF. The option This year has only the bills of the current calendar year.',
        },
    },
    {
        key: 'transactions',
        num: 4,
        label: 'Customer transactions',
        shortLabel: 'Transactions',
        whatContains: 'Customer credit entries (You gave and You got).',
        acceptedLabel: 'PDF or Excel (.xlsx)',
        accept: '.pdf,.xlsx',
        whereToFind: {
            steps: [
                'Open Khatabook and tap Parties.',
                'Tap View Reports.',
                'Below Customer Reports, tap Customer Transactions report.',
                'Tap the report duration and select All.',
                'Tap Download and save the PDF.',
            ],
            tip: 'Select All, or the balances will not agree.',
        },
    },
    {
        key: 'review',
        num: 5,
        label: 'Check and import',
        shortLabel: 'Check & import',
        whatContains: 'Check counts, balances, and conflicts before import.',
        acceptedLabel: '',
        accept: '',
    },
];

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatRupees(value) {
    if (value === null || value === undefined || value === '') return '0';
    const str = String(value).trim();
    const neg = str.startsWith('-');
    const clean = neg ? str.slice(1) : str;
    const [intRaw, decRaw = ''] = clean.split('.');
    const intNum = Number(intRaw || '0');
    const intText = Number.isFinite(intNum) ? intNum.toLocaleString('en-IN') : intRaw;
    const decDigits = decRaw.slice(0, 2);
    const hasCents = Number(decDigits || '0') > 0;
    const sign = neg ? '-' : '';
    return hasCents ? `${sign}${intText}.${decDigits.padEnd(2, '0')}` : `${sign}${intText}`;
}

export function formatDateDisplay(value) {
    if (!value) return '-';
    const raw = String(value).trim();
    const datePart = raw.slice(0, 10);
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datePart);
    if (match) {
        const y = Number(match[1]);
        const m = Number(match[2]);
        const d = Number(match[3]);
        if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
            return `${String(d).padStart(2, '0')} ${MONTHS[m - 1]} ${y}`;
        }
    }
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
        return `${String(parsed.getDate()).padStart(2, '0')} ${MONTHS[parsed.getMonth()]} ${parsed.getFullYear()}`;
    }
    return raw;
}

export function normalizeName(name) {
    if (!name) return '';
    return String(name).trim().replace(/\s+/g, ' ').toLowerCase();
}

export function formatJobStatus(status) {
    if (status === 'IMPORTED') return 'Imported';
    if (status === 'UNDONE') return 'Undone';
    if (status === 'DRAFT') return 'Draft';
    return status || '-';
}

export function formatStepTotals(step, totals) {
    if (!totals || typeof totals !== 'object') return [];
    if (step === 'customers') {
        const out = [
            { label: 'Customers', value: String(totals.count ?? 0) },
            { label: 'With phone', value: String(totals.withPhone ?? 0) },
            { label: 'Without phone', value: String(totals.withoutPhone ?? 0) },
        ];
        if (totals.youGetTotal !== null && totals.youGetTotal !== undefined) {
            out.push({ label: 'You will get', value: `₹${formatRupees(totals.youGetTotal)}` });
        }
        if (totals.youGiveTotal !== null && totals.youGiveTotal !== undefined) {
            out.push({ label: 'You will give', value: `₹${formatRupees(totals.youGiveTotal)}` });
        }
        return out;
    }
    if (step === 'stock') {
        return [
            { label: 'Products', value: String(totals.count ?? 0) },
            { label: 'Total qty', value: String(totals.qtySum ?? 0) },
            { label: 'Zero stock', value: String(totals.qtyZero ?? 0) },
            { label: 'Sale value', value: `₹${formatRupees(totals.saleValueSum)}` },
            { label: 'Purchase value', value: `₹${formatRupees(totals.purchaseValueSum)}` },
        ];
    }
    if (step === 'sales') {
        return [
            { label: 'Bills', value: String(totals.bills ?? 0) },
            { label: 'Bill total', value: `₹${formatRupees(totals.billTotal)}` },
            { label: 'Received', value: `₹${formatRupees(totals.receivedTotal)}` },
            { label: 'Unpaid', value: `₹${formatRupees(totals.unpaidTotal)}` },
            { label: 'Items total', value: `₹${formatRupees(totals.itemSum)}` },
        ];
    }
    if (step === 'transactions') {
        const out = [
            { label: 'Entries', value: String(totals.entries ?? 0) },
            { label: `You gave (${totals.gaveCount ?? 0})`, value: `₹${formatRupees(totals.gaveTotal)}` },
            { label: `You got (${totals.gotCount ?? 0})`, value: `₹${formatRupees(totals.gotTotal)}` },
        ];
        if (totals.firstDate || totals.lastDate) {
            out.push({
                label: 'Date range',
                value: `${formatDateDisplay(totals.firstDate)} - ${formatDateDisplay(totals.lastDate)}`,
            });
        }
        return out;
    }
    return [];
}

export function groupConflicts(conflicts) {
    const groups = [];
    const byKey = new Map();

    for (const item of conflicts || []) {
        const rawName = item.customerName || item.name || '';
        const phone = item.phone || '';
        // Keep customers step conflicts separate so Walk-in never appears for them.
        const scope = item.step === 'customers' ? 'customers' : 'other';
        const key = `${scope}||${normalizeName(rawName)}||${phone}`;
        let group = byKey.get(key);
        if (!group) {
            group = {
                key,
                name: rawName,
                phone: phone || null,
                reason: item.reason || item.error || 'Customer match needs a choice.',
                steps: [],
                hasSales: false,
                candidates: [],
                candidateKeys: new Set(),
                items: [],
            };
            byKey.set(key, group);
            groups.push(group);
        }
        group.items.push(item);
        if (item.step && !group.steps.includes(item.step)) {
            group.steps.push(item.step);
        }
        if (item.step === 'sales') {
            group.hasSales = true;
        }
        for (const cand of item.candidates || []) {
            const cKey = cand.customerKey || cand.id || `${cand.name}|${cand.phone || ''}`;
            if (!group.candidateKeys.has(cKey)) {
                group.candidateKeys.add(cKey);
                group.candidates.push(cand);
            }
        }
    }

    return groups;
}
