-- Built-in plans: show only features Kalpak has, and the ones decided per plan (Automatic/Hybrid
-- assignment, chatbot, AI on Professional and Enterprise). Plan text the super admin already
-- changed is left as it is.

UPDATE subscription_plans SET highlights = ARRAY['Up to 5 staff members, 1 department', 'Unlimited tickets from the customer portal and e-mail', 'Manual assignment by department heads', 'Customer, machine and product records', 'Deadline (SLA) tracking on every ticket', 'E-mail and in-app notifications', 'Basic dashboard and reports', 'Two-factor login and audit log']::text[]
WHERE code = 'STARTER' AND highlights = ARRAY['Up to 5 Technicians / Staff Members', 'Full Ticket & Service Call Management', 'Customer Directory & Machinery Registry', 'Products & Standard Services Catalog', 'Real-Time Status & SLA Aging Tracking', 'Audit Logging & 2-Factor Authentication']::text[];

UPDATE subscription_plans SET description = 'Manage service calls, customer history and your support team from one place.'
WHERE code = 'STARTER' AND description = 'Manage service calls, customer history, and support team operations from one centralized system.';

-- Feature switches added since the plan was created (an existing setting wins)
UPDATE subscription_plans SET features = jsonb_build_object('chatbot', false, 'aiChatbot', false, 'aiRouting', false) || features::jsonb
WHERE code = 'STARTER';

UPDATE subscription_plans SET highlights = ARRAY['Everything in Starter', 'Up to 25 staff members, 5 departments', 'Automatic and Hybrid assignment (department, skill, workload)', 'Customer chatbot with AI answers', 'AI routing for unclear and Indian-language tickets', '1,000 AI calls a month included', 'Overdue escalation to heads and admins', 'Employees raise tickets for customers', 'Advanced reports, bulk import and export']::text[]
WHERE code = 'PROFESSIONAL' AND highlights = ARRAY['Up to 25 Technicians & Dispatchers', 'Automatic Assignment (Role, Skill & Dept)', 'Workload Balancing (Equal Distribution)', 'Employee-on-Behalf Ticket Creation', 'Mobile + Web Access & Push Alerts', 'Ticket Aging & Escalation Alerts', 'Bulk Import/Export & API Integration', '14-Day Free Trial Full Access']::text[];

UPDATE subscription_plans SET description = 'Automatic and Hybrid ticket assignment, escalations and a customer chatbot with built-in AI.'
WHERE code = 'PROFESSIONAL' AND description = 'Automate ticket routing, balance staff workload, and enable mobile technician field updates.';

-- Feature switches added since the plan was created (an existing setting wins)
UPDATE subscription_plans SET features = jsonb_build_object('chatbot', true, 'aiChatbot', true, 'aiRouting', true) || features::jsonb
WHERE code = 'PROFESSIONAL';

UPDATE subscription_plans SET highlights = ARRAY['Everything in Professional', 'Unlimited staff members and departments', 'WhatsApp notifications', 'Custom deadlines and escalation rules', '5,000 AI calls a month included']::text[]
WHERE code = 'ENTERPRISE' AND highlights = ARRAY['Unlimited Technicians & Admins (9,999)', 'Multi-Location & Multi-Organization Support', 'Email + WhatsApp + Push Notifications', 'Custom SLA Policies & Priority Rules', 'Custom Ticket Fields & Workflow Builder', 'Dedicated Account Manager & 99.9% Uptime SLA', 'Unlimited Storage & Custom Data Retention', 'SSO / SAML Enterprise Authentication']::text[];

UPDATE subscription_plans SET description = 'For larger service organisations: no staff or department limits, WhatsApp alerts and your own escalation rules.'
WHERE code = 'ENTERPRISE' AND description = 'Scale across multiple branches, territories, and integrate with custom ERP and CRM systems.';

-- Feature switches added since the plan was created (an existing setting wins)
UPDATE subscription_plans SET features = jsonb_build_object('chatbot', true, 'aiChatbot', true, 'aiRouting', true) || features::jsonb
WHERE code = 'ENTERPRISE';

-- Switches for things Kalpak does not offer (they never did anything)
UPDATE subscription_plans SET features = features::jsonb - 'mobileAccess' - 'apiIntegration' - 'customWorkflows' - 'multiLocation' - 'ssoSaml' - 'dedicatedManager' - 'slaUptime999';
