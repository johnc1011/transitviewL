globalThis.ArrivalAnnouncer = {
    create(options) {
        const speechCfg = globalThis.TRANSIT_CONFIG?.frontend?.spokenArrivals || {};
        const maxAnnouncements = options.maxAnnouncements ?? speechCfg.maxAnnouncements ?? 3;
        const intervalMs = options.intervalMs ?? speechCfg.intervalMs ?? 30000;
        let enabled = false;
        let valid = false;
        let arrivals = [];
        let timer = null;

        function announce() {
            if (!enabled || !valid) return;
            const live = arrivals.filter(a => !String(a.route || '').includes('*')).slice(0, maxAnnouncements);
            if (!live.length) return;
            const text = live.map(a => {
                const secs = a.predicted_seconds_int;
                const epoch = a.predicted_epoch;
                const hasTiming = (epoch != null && !isNaN(epoch)) || (secs != null && !isNaN(secs));
                const when = hasTiming ? options.relative(secs, epoch) : (a.predicted_arrival || '');
                return `Route ${a.route}, ${when}`;
            }).join('. ');
            options.cancel();
            options.speak(text);
        }

        function invalidate() {
            valid = false;
            arrivals = [];
            options.cancel();
        }

        return {
            isValid: () => valid,
            enable() {
                if (enabled) return;
                enabled = true;
                timer = options.schedule(announce, intervalMs);
                announce();
            },
            disable() {
                enabled = false;
                if (timer !== null) options.clear(timer);
                timer = null;
                invalidate();
            },
            invalidate,
            pause: invalidate,
            data(data) {
                const first = !valid;
                arrivals = data?.next_five_arrivals || [];
                valid = true;
                if (first) announce();
            },
        };
    },
};
