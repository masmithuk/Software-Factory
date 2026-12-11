# Checklist: low tier (short)

Each item names the finding `category` to use.

- [ ] The change does what its diff claims, with no obvious logic slip. → `error-handling` or `null-handling`
- [ ] No secret, token, key or connection string appears. → `secret-like`
- [ ] No real-looking personal data (names, emails, NI numbers, phone numbers, postcodes, vehicle regs, card/bank numbers). → `live-data-like`
- [ ] Behaviour that changed has a test, or the change is docs/config only. → `missing-test`
- [ ] Docs and comments match what the code now does. → `style-rule`
