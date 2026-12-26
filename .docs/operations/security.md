# Application security

Use [private reporting](../../.github/SECURITY.md) for suspected SDK vulnerabilities. This guide covers the host application’s responsibilities.

## Identity and access

- Authenticate every request and verify workspace membership before binding a client. Derive the user and workspace on the server. Reject an invalid identity. Never fall back to workspace access.
- Treat workspace clients as administrative. Check access to shared resources with `authorize` and restrict target execution with `canRun`. Check business permissions again inside tools.
- Map a verified platform sender to a local account. Reject unknown senders. Preserve the raw signed webhook body. Use different signing secrets for different environments.
- Use independent database roles and schemas where complete isolation is needed. Treat a shared store as a shared identity and data boundary.

## Tools, untrusted content and reviews

A model can repeat instructions from a file, email or website. Treat model arguments and retrieved content as untrusted. Limit tool availability, validate schemas, bind data queries to the actual actor and constrain outbound destinations. Keep authentication tokens outside prompts and tool outputs. Return only fields the model needs through `toModel`.

Require explicit review for sensitive operations. Show the saved recipient, amount, currency and action. Resolve reviewer eligibility on the server. Recheck edited requests. Limit grants and revoke stale ones. Treat approval links as secrets and deliver them only in private conversations.

Set tool timeouts and agent budgets. A timeout or cancellation cannot roll back a committed external action. Use stable operation IDs and reconcile unknown receipts before another write.

## Data handling

Use a credential store for provider keys and connected accounts. Return credentials only for authorized actors and audiences. Reject a private connection in a shared conversation when its data cannot be shared. Rotate credentials at the host and provider.

Protect run records, wait payloads, delivery data, files and logs. The logger can receive raw errors. Keep prompt tracing off in customer-facing routes. The playground uses synthetic identities and full traces and is intended for local use.

Define a retention policy for records, backups and downstream tools. Resolve active work and remove schedules before erasure. Test the [erasure limits](../project/status.md#known-limits) for shared content, historical copies and rewritten text. Avoid storing sensitive data you cannot remove.
