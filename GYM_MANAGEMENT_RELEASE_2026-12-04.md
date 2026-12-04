# INNOVEX GYM MANAGEMENT SYSTEM

## Financial Reports and Admission Billing Release

Release date: 2026-12-04

Status: Local development release.
Production admission billing activation: Disabled.

## 1. Architecture

- Node.js and Express REST API.
- MySQL 8 financial and operational database.
- Flutter Gym Management application.
- Separate Flutter Platform Super Admin application.
- Organization-bound devices.
- Permission-controlled active branch selection.
- Contabo Ubuntu VPS.
- Docker-based API deployment.
- Caddy reverse proxy.
- Production API container: innovex-gym-api.

## 2. Branch and organization rules

- All financial records are organization-scoped.
- Device registration branch is a reference.
- The authenticated active branch controls operational context.
- Member registration branch is retained for analytics.
- Attendance records use the actual attendance branch.
- Financial reports respect authorized reporting branch scope.
- Admission invoice management uses the invoice or registration branch.
- Cross-branch payment collection requires appropriate permissions.
- Client-supplied branch information is not trusted as authorization.

## 3. Five financial reports

### Collection and Revenue Report

- Admission, membership and program billing categories.
- Daily, monthly, annual and custom periods.
- Date, month, category and plan/program analysis.
- Gross receipts, refunds and net collections.
- Current outstanding balance.
- Split payment-method analysis.
- Membership plan revenue distributed by invoice allocations.
- Unallocated receipt amounts reported separately.
- Currency totals maintained independently.

### Outstanding Payments Report

- Admission, membership and program categories.
- Invoice-wise and member-wise views.
- Unpaid, partially settled and overdue filters.
- Member name and code search.
- Contact information controlled by member access permissions.
- Category-wise outstanding balances.
- Current invoice snapshot reporting.

### Refund and Adjustment Report

- Admission and membership refunds and waivers.
- Separate refund and waiver totals.
- Category and adjustment-type filters.
- Member and transaction-reference searches.
- Program adjustments are not invented where unsupported.

### Collection Performance Report

- Staff and branch reporting.
- Gross staff receipt attribution.
- Branch gross receipts, refunds and net collections.
- Staff selector retains eligible staff options.
- Overall comparison and category breakdown.
- Separate currency totals.

### Member Account Statement

- Admission, membership and program invoice ledger.
- Opening, debit, credit and closing balances.
- Invoice-level reconciliation.
- Category and overall currency running balances.
- Page boundary validation.
- Complete export reconciliation.
- Historical balances reflect currently issued and posted records.
- Not an immutable historical audit reconstruction.

## 4. Financial report exports

- PDF and Excel formats.
- Report scope and filter metadata.
- Summary and transaction records.
- Charts and available financial breakdowns.
- Export requires member_billing.reports.export permission.
- Android native save/open integration.
- Desktop and iOS native export parity remains pending.

## 5. Admission fee module

- Independent one-time admission invoice.
- Organization admission fee settings.
- Default amount and currency.
- Optional partial payments.
- Registration fee configuration.
- Pay Now and Pay Later workflows.
- Manual invoice assignment.
- Permanent invoice cancellation before transaction history.
- Separate payment, refund and waiver ledgers.
- Split payment methods.
- Transaction void operations.
- Receipt generation and transaction history.
- Admission outstanding collections.
- Combined dashboard and financial reporting.
- Existing legacy fee migration.

## 6. Financial integrity

- Exact decimal and integer-cent calculations.
- Organization-scoped financial identifiers.
- Transactional financial updates.
- Member-first and invoice-level operation locks.
- Idempotent payment and adjustment requests.
- Overpayment prevention.
- Refund and waiver balance validation.
- Original transaction history retained.
- No currency mixing.
- Financial audit records.
- Invoice cancellation prohibited after payment or waiver history.

## 7. Saved financial operation recovery

- Secure local persistence before sending mutations.
- Original request identity retained during retry.
- Duplicate operation protection.
- Read-only saved payment verification.
- Read-only saved adjustment verification.
- Posted and subsequently voided records can be verified.
- Original branch and permissions required.
- Requests without matching records remain unresolved.
- Secure storage rechecked before retry and deletion.

IMPORTANT:
Permanent cancellation of an unresolved request is not implemented.
Never delete unresolved requests solely because a lookup returns no record.
A durable cancellation mechanism or approved reconciliation procedure
is required before treating such requests as safely cancelled.

## 8. Security

- Organization and branch authorization.
- Admission operation-specific permissions.
- Phone and NIC search restricted by member contact visibility permission.
- Read-only database transactions for recovery checks.
- Admission receipt branding access for authorized staff.
- Explicit financial report export permission.
- Financial history retained after reversal.
- No raw member search terms in protected report audit metadata.

## 9. Other application improvements

- Responsive phone and tablet layouts.
- Shared application notification styling.
- Organization branding.
- Member QR generation and download.
- Android WhatsApp QR attachment workflow.
- Fitness measurement input icons.
- Payments screen automatic refresh.
- Outstanding-only payment collections.
- Professional outstanding collection PDF layout.
- Member contact numbers in authorized reports.

## 10. Release validation

Local validation must include:

- Node.js syntax checks.
- Financial report regression unit tests.
- Admission payment and adjustment recovery tests.
- Invoice eligibility tests.
- Export permission tests.
- Full Flutter static analysis.
- Android debug APK build.
- Git whitespace validation.

## 11. Production rollout gates

Before enabling admission billing:

1. Push reviewed source files to GitHub.
2. Back up the production database securely.
3. Deploy the API with billingReady=false.
4. Confirm container health and API startup.
5. Verify report SQL against the real MySQL schema.
6. Reconcile financial report totals by currency and branch.
7. Test authenticated API permissions and tenant isolation.
8. Test concurrent financial operations in a safe test environment.
9. Test saved-operation recovery and interrupted requests.
10. Confirm unresolved-request handling procedure.
11. Test Android reports, receipts, filters and exports.
12. Verify both authorized and restricted staff workflows.
13. Confirm existing legacy balances.
14. Enable admission billing only after approval.

## 12. Remaining scope

- Production integration and concurrency testing.
- Safe permanent cancellation of unresolved financial requests.
- Dedicated expanded report permissions, where required.
- Non-financial report implementation beyond existing live reports.
- Desktop and iOS native export support.
- Final admission billing activation.

This release record supplements the original project master document.
It does not replace earlier project history.