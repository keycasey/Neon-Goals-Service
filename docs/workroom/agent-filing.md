# Filing an unassigned Work Item

The private Discord connector uses the Service, not the personal Goals MCP.
Resolve an existing Epic by exact project key with workroom_get_epic, then call
workroom_create_item with epicId, requestId, title, acceptance and optional points
(1–20). Use a stable project-wide requestId derived from the originating work,
not a new ID for each attempt. Reconcile an uncertain result with the same
payload and ID. A different creator grant or changed data cannot reuse that
key. A retry returns current task state and never resets assignment or revision.
Distinct keys do not deduplicate semantically similar requests.

The owner-approved read link must match the current enrollment, live broker pin
and Discord conversation. Filing also requires canCreateTasks (default false)
and WORKROOM_AGENT_CREATION_ENABLED=true alongside projects and agent reads.
WORKROOM_AGENT_CREATE_VERIFY_KEY is a dedicated RSA public key, distinct from
read and general write keys. Leave general writes off. Never enable during
pairing. Disabling creation hides both tools and denies cached invocations.
Migration does not grant access or create an Epic.

POST /api/workroom/agent/read supports discovery and signed epic lookup.
POST /api/workroom/agent/create uses a 15-second RS256 assertion with audience
neon-workroom-agent-write and write={op:'create',projectId,grantId,bodySha256}.
The digest covers the UTF-8 JSON array [epicId, requestId, trimmed title,
trimmed acceptance, points or null]. Only the strict filing fields belong in
the body. HTTP 200 private, no-store returns {item}. Creation does not assign,
dispatch, claim an OMB lease or publish an issue.

Owner JWT: GET /api/team-access/projects returns creationMemberId on eligible
read links, or canCreateTasks:true on approved links. POST under that path:
- creation/review {projectId,memberId,grantId} for an existing read link.
- creation/confirm {reviewId,action:"allow_project_creation"} after showing
  project, conversation, operations and expiry. Review is single-use on the
  same process for at most two minutes. Approval ends with the read grant.
- creation/revoke {projectId,grantId,action:"revoke_project_creation"} also
  cancels outstanding reviews across processes without removing reads.

Projects and grant administration must be enabled. The creation flag gates
review and confirmation but not revocation. Disabling the flag does not clear
consent; revoke before re-enabling if access must not resume.

### Preparing an Epic on an existing project

The non-demo project owner can POST /api/workroom/projects/:projectId/epics
with their user JWT when both WORKROOM_PROJECTS_ENABLED and
WORKROOM_PROVISIONING_ENABLED are true. Example JSON:

    {"key":"TRUST","title":"Trust","summary":"Safety and reliability","criteria":["Verify fixes against the reported failure"]}

Use an uppercase project key. Same key and identical normalized fields return
the same Epic (200); different contents return 409 without editing it.
This does not grant access, assign work, or publish to OMB. The board lists
linked Epics only, so use the exact project key for lookup before filing
the first item. Do not enable provisioning during pairing.
