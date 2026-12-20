# Sidebar counts

One permission-filtered aggregate read supplies the operational badges. Pending for Parts additionally uses its existing authorized page reader; no new SQL is required for that badge.

| Sidebar | Meaning |
| --- | --- |
| Stock Received | Original quantities in recorded receipts, including separately received replacement receipts |
| IMEI Entry | Receipt units still awaiting an IMEI entry |
| Initial QC | Inspection pending, excluding saved inspections awaiting issuance |
| Lab & Glass Issuance | Saved inspections awaiting transfer |
| Return/Replacement | Unique phones with requested/approved supplier returns |
| Lab & Glass | Unique phones with active Lab/Glass steps |
| Pending for Parts | The complete active phone total returned by the Pending for Parts page reader, including phones beyond its first 50-row page |
| Parts | Unique IMEIs awaiting parts issue or pending return review, counted once across both |
| Final QC | Unique phones with active Final QC work |
| B-DEPT | Unique phones with active B-DEPT work |
| Ready Stock | All currently eligible ready phones, including direct Initial QC releases; no date filter |
| Box Entry | Nonempty draft/recheck boxes |
| Accounts | Boxes whose workflow state is awaiting Accounts verification |
| Stock Exported | Distinct shipped phones in verified/exported boxes |
| Stock Journey | Distinct recorded phones in undeleted jobs |

Accounts > Verify Box uses exactly the same count as the sidebar Accounts badge, independently of date/search filters and 50-row table pagination. Draft, recheck, historical and already verified boxes are excluded. Resubmitting a recheck box puts it back in the Accounts count.

Exact counts are displayed, never 99+. The Pending for Parts badge displays a verified zero as `0`; other existing badges retain their current zero behavior. Counts load on page entry and Refresh sidebar counts; no passive business-data polling is added. The Pending for Parts badge also refreshes after confirmed local receive/transfer and Issue Back actions through their existing notifications-changed event. In-flight replies predating those actions are discarded and one fresh read follows. Temporary count failures retain the last verified count with a stale tooltip; malformed or failed initial reads do not invent zero. Sign-out, office lock, page hide and permission changes clear counts safely.

Reports, settings, search and overview shortcuts have no invented pending counters. Counts do not grant access to a page or action, disclose names, or change a record.

For the local Mac Pending for Parts badge update, see README-Pending-Parts-Badge.md. Applying this local update does not publish the website or modify Supabase. Publishing and database changes require a separate user request.
