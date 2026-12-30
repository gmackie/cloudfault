# Packed CloudFault workflow qualification

Run from the CloudFault repository root with Node 22 and npm 11. The fixture uses a packed CloudFault install and a separate engine lockfile.

```sh
npm install --no-audit --no-fund
npm run build
pack_dir=$(mktemp -d)
tarball=$(npm pack --workspace @gmacko/cloudfault --pack-destination "$pack_dir" --json | node -p 'JSON.parse(require("node:fs").readFileSync(0))[0].filename')
npm install --prefix "$pack_dir/consumer" --ignore-scripts --strict-peer-deps --no-audit --no-fund "$pack_dir/$tarball"
npm ci --prefix examples/durable-engine-qualification --ignore-scripts --strict-peer-deps --no-audit --no-fund
CLOUDFAULT_CONSUMER="$pack_dir/consumer" node --test examples/durable-engine-qualification/qualification.test.mjs
```

- Effect 4.2.1 native workflow retries a real activity after CloudFault drops the receiver's reply. The independent receiver records two calls with one logical identity and one committed effect.
- An Effect-wrapped Durability 5.7.2 handler exercises the same lost-reply contract.
- A hybrid Durability registration replays native workflow admission after replacing workerd. The independent receiver witnesses the second attempt in the replacement before the test reads either actor. Both admissions resolve to the original execution, and the receiver records one effect even if the activity is delivered twice. The recovery budget accounts for Durability's persisted physical alarm, which can be later than the retry's eligibility time.

The Worker bundle uses `nodejs_compat` and contains one physical Effect installation. The receiver retains its ledger outside workerd while the actors use SQLite on a shared local persistence directory. This is functional evidence for the pinned local engines. It supplies no hosted timing or cross-engine throughput measurements.
