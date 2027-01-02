"use client";
// Settings > General: Manual or Automatic WhatsApp messages. Only an owner can change them.
import React, { useEffect, useState } from 'react';
import { api } from '@/lib/api';

const MODES = [
    {
        value: 'MANUAL',
        label: 'Manual',
        help: 'You press Send in WhatsApp for each bill. It is free.',
    },
    {
        value: 'AUTO',
        label: 'Automatic',
        help: 'EZTRACK sends each new bill from your WhatsApp number. It uses your Fast2SMS credits.',
    },
];

export default function WhatsAppSendSettings({ settings, savedMode, onChange, onOpenWhatsApp, inputStyle, labelStyle }) {
    const [isOwner, setIsOwner] = useState(false);
    const [auto, setAuto] = useState(null);
    const [failed, setFailed] = useState(false);
    // An old server has no automatic send.
    const [noRoute, setNoRoute] = useState(false);

    useEffect(() => {
        let cancelled = false;
        api.get('/api/auth/me')
            .then((res) => { if (!cancelled && res.ok) setIsOwner(res.data?.role === 'OWNER'); })
            .catch(() => {});
        api.get('/api/whatsapp/auto-status')
            .then((res) => {
                if (cancelled) return;
                if (res.ok) setAuto(res.data);
                else if (res.status === 404) setNoRoute(true);
                else setFailed(true);
            })
            .catch(() => { if (!cancelled) setFailed(true); });
        return () => { cancelled = true; };
    }, [savedMode]);

    if (noRoute) return null;

    const mode = settings.whatsappSendMode ?? 'MANUAL';
    const missing = auto?.missing || [];

    return (
        <fieldset className="mt-6 pt-6 border-t border-zinc-200 dark:border-zinc-800" data-testid="whatsapp-send-mode">
            <legend className="sr-only">Send WhatsApp messages</legend>
            <p className="text-sm font-bold text-zinc-900 dark:text-white mb-3">Send WhatsApp messages</p>
            <div className="space-y-3">
                {MODES.map((item) => (
                    <div key={item.value} className="flex items-start gap-3">
                        <input
                            type="radio"
                            id={`whatsappSendMode-${item.value}`}
                            name="whatsappSendMode"
                            value={item.value}
                            checked={mode === item.value}
                            disabled={!isOwner || (item.value === 'AUTO' && !auto?.ready && mode !== 'AUTO')}
                            onChange={onChange}
                            aria-describedby={`whatsappSendMode-${item.value}-help`}
                            className="mt-1 w-4 h-4 text-primary focus:ring-primary"
                        />
                        <div>
                            <label htmlFor={`whatsappSendMode-${item.value}`} className="text-sm font-medium text-zinc-900 dark:text-white">
                                {item.label}
                            </label>
                            <p id={`whatsappSendMode-${item.value}-help`} className="text-xs text-zinc-500">{item.help}</p>
                        </div>
                    </div>
                ))}
            </div>

            {auto && !auto.ready && (
                <div className="mt-3 text-sm text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg p-3">
                    <p className="font-semibold">Automatic needs this first:</p>
                    <ul className="list-disc pl-5">
                        {missing.map((text) => <li key={text}>{text}</li>)}
                    </ul>
                    <button type="button" onClick={onOpenWhatsApp} className="mt-1 underline font-semibold">
                        Open Settings &gt; WhatsApp
                    </button>
                </div>
            )}
            {failed && <p className="mt-3 text-xs text-zinc-500">The WhatsApp status is not available now.</p>}

            <div className="mt-4 max-w-xs">
                <label htmlFor="whatsappLowBalance" className={labelStyle}>Low balance warning (Rs)</label>
                <input
                    id="whatsappLowBalance"
                    data-testid="whatsapp-low-balance"
                    type="number"
                    name="whatsappLowBalance"
                    min="0" step="0.01"
                    value={settings.whatsappLowBalance ?? ''}
                    onChange={onChange}
                    disabled={!isOwner}
                    className={inputStyle}
                    onWheel={(e) => e.target.blur()} />
            </div>
            {typeof auto?.balance === 'number' && (
                <p className="mt-2 text-sm text-zinc-700 dark:text-zinc-300">
                    WhatsApp balance: Rs {auto.balance.toLocaleString('en-IN')}
                </p>
            )}
            {!isOwner && <p className="mt-2 text-xs text-zinc-500">Only the owner can change these.</p>}
        </fieldset>
    );
}
