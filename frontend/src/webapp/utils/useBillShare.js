import { useEffect, useRef, useState } from 'react';
import { shareViaWhatsApp } from './whatsappShare';

const IDLE = { bill: null, sharing: false, result: null };

/**
 * The WhatsApp share state of one bill. When the bill closes or changes, its share stops:
 * it shows no notice, opens no chat and copies nothing.
 *
 * @param {*} bill — identifies the open bill. null when no bill is open.
 */
export function useBillShare(bill) {
    const [state, setState] = useState(IDLE);
    const current = useRef({ controller: null, busy: false });

    useEffect(() => () => {
        current.current.controller?.abort();
        current.current = { controller: null, busy: false };
        setState(IDLE);
    }, [bill]);

    // work() starts now, in the click. It resolves to the next result.
    const run = async (work, result, onError) => {
        const own = current.current;
        if (own.busy) return;
        own.busy = true;
        own.controller = own.controller || new AbortController();
        const { signal } = own.controller;
        setState({ bill, sharing: true, result });
        try {
            const next = await work(signal);
            if (!signal.aborted) setState({ bill, sharing: false, result: next });
        } catch (err) {
            if (!signal.aborted) {
                setState(IDLE);
                onError(err);
            }
        } finally {
            own.busy = false;
        }
    };

    const shown = state.bill === bill ? state : IDLE;
    return {
        sharing: shown.sharing,
        result: shown.result,
        share: (phone, prepare, onError) =>
            run((signal) => shareViaWhatsApp(phone, prepare, signal), null, onError),
        // The button of the notice. Its action gives the next result.
        runAction: (onError) => run(async () => shown.result.action(), shown.result, onError),
    };
}
