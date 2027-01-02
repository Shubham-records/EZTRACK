// Save logic for the gym settings form. The backend owns the setting defaults.
// Do not add defaults here.

const NUMERIC_KEYS = [
    'admissionGSTPercent', 'reAdmissionGSTPercent', 'renewalGSTPercent', 'proteinGSTPercent', 'invoiceStartNumber',
    'lowStockThreshold', 'expiryWarningDays', 'expiryRange',
    'postExpiryGraceDays', 'admissionExpiryDays', 'readmissionDiscount',
    'admissionFee', 'reAdmissionFee', 'reminderDaysBefore', 'whatsappLowBalance',
];

// Only an owner can change these. Send them only when they changed.
const OWNER_KEYS = ['whatsappSendMode', 'whatsappLowBalance'];

const isMissing = (value) => value === null || value === undefined;

// Whole numbers of 1 or more. The labels match the backend messages.
const MIN_ONE_LABELS = {
    expiryRange: 'Plan Expiry Alert',
    postExpiryGraceDays: 'Plan Expiry Grace',
    admissionExpiryDays: 'Admission Expiry',
    expiryWarningDays: 'Expiry Warning',
    reminderDaysBefore: 'Reminder Days Before Expiry',
    lowStockThreshold: 'Low Stock Threshold',
    reorderPoint: 'Reorder Point',
    invoiceStartNumber: 'Starting Invoice Number',
};

// Numbers of 0 or more: [label, largest permitted value]. A 0 is a real value.
const ZERO_OK_RULES = {
    admissionFee: ['Admission Fee'],
    reAdmissionFee: ['Re-Admission Fee'],
    readmissionDiscount: ['Readmission Discount', 100],
    admissionGSTPercent: ['Admission GST %', 100],
    reAdmissionGSTPercent: ['Re-Admission GST %', 100],
    renewalGSTPercent: ['Renewal GST %', 100],
    whatsappLowBalance: ['Low balance warning'],
    proteinGSTPercent: ['Protein GST %', 100],
};

// Give the message for a 0-or-more setting that is out of range, or ''.
function rangeError(key, value) {
    if (!ZERO_OK_RULES[key]) return '';
    const [name, max] = ZERO_OK_RULES[key];
    if (!(value >= 0)) return `${name} must be 0 or more.`;
    if (max !== undefined && value > max) return `${name} must be from 0 to ${max}.`;
    return '';
}

// Give the message for the first changed value that is not valid, or '' if all are valid.
export function findInvalidSetting(payload, initialSettings) {
    for (const [key, value] of Object.entries(payload)) {
        if (value === initialSettings[key]) continue;
        const label = MIN_ONE_LABELS[key];
        if (label) {
            if (!(value >= 1)) return `${label} must be 1 or more.`;
            if (!Number.isInteger(value)) return `${label} must be a whole number.`;
        }
        const message = rangeError(key, value);
        if (message) return message;
    }
    return '';
}

// Make the PUT body from the form values and the saved values.
export function prepareSettingsSave(settings, initialSettings) {
    const payload = { ...settings };
    // The bill types have their own GST percent. Do not send the old single value.
    delete payload.memberGSTPercent;
    let emptiedNumber = false;
    for (const [key, value] of Object.entries(payload)) {
        const saved = initialSettings[key];
        if (NUMERIC_KEYS.includes(key) && (value === '' || Number.isNaN(value))) {
            // An empty number field keeps its saved value.
            emptiedNumber = true;
            payload[key] = saved;
        }
        // Do not send a missing value, or a blank text for a value that did not load.
        if (isMissing(payload[key]) || (payload[key] === '' && isMissing(saved))) {
            delete payload[key];
        }
        // The server rejects a value out of range. Do not send back an old one that did not change.
        if (!isMissing(saved) && payload[key] === saved && rangeError(key, saved)) {
            delete payload[key];
        }
    }
    for (const key of OWNER_KEYS) {
        if (payload[key] === initialSettings[key]) delete payload[key];
    }
    const changed = Object.keys(payload).some((key) => payload[key] !== initialSettings[key]);
    return { payload, changed, emptiedNumber };
}

// Show the saved values in the form. Keep each value that the user changed after Save started.
export function applySavedSettings(current, submitted, saved) {
    const next = {};
    for (const key of new Set([...Object.keys(current), ...Object.keys(saved)])) {
        const source = Object.is(current[key], submitted[key]) ? saved : current;
        if (Object.prototype.hasOwnProperty.call(source, key)) next[key] = source[key];
    }
    return next;
}
