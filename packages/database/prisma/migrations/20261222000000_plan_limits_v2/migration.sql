-- Plan changes of 22 Dec 2026: Starter gets 2 departments, bulk import, the FAQ chatbot and an
-- overdue e-mail to admins; Enterprise covers up to 75 staff. Like 20261220000000_plan_feature_text,
-- only values still at the old built-in default change: anything the super admin edited is kept.

-- Starter: 1 → 2 departments
UPDATE subscription_plans SET limits = jsonb_set(limits::jsonb, '{maxDepartments}', '2'::jsonb)
WHERE code = 'STARTER' AND limits::jsonb ->> 'maxDepartments' = '1';

-- Starter: FAQ chatbot on (it was off by default, set by the earlier migration) and bulk import on
UPDATE subscription_plans SET features = jsonb_set(features::jsonb, '{chatbot}', 'true'::jsonb)
WHERE code = 'STARTER' AND features::jsonb ->> 'chatbot' = 'false';

-- Bulk import is new: on for every built-in plan unless already set
UPDATE subscription_plans SET features = jsonb_build_object('bulkImport', true) || features::jsonb
WHERE code IN ('STARTER', 'PROFESSIONAL', 'ENTERPRISE');

UPDATE subscription_plans SET highlights = ARRAY['Up to 5 staff members, 2 departments', 'Unlimited customers and customer-portal users', 'Unlimited tickets from the customer portal and e-mail', 'Manual assignment by department heads', 'Customer, machine and product records, with bulk import', 'Deadline (SLA) tracking, with an e-mail to admins when a ticket is overdue', 'Customer chatbot answering from your FAQ', 'E-mail and in-app notifications', 'Basic dashboard and reports', 'Two-factor login and audit log']::text[]
WHERE code = 'STARTER' AND highlights = ARRAY['Up to 5 staff members, 1 department', 'Unlimited tickets from the customer portal and e-mail', 'Manual assignment by department heads', 'Customer, machine and product records', 'Deadline (SLA) tracking on every ticket', 'E-mail and in-app notifications', 'Basic dashboard and reports', 'Two-factor login and audit log']::text[];

UPDATE subscription_plans SET highlights = ARRAY['Everything in Starter', 'Up to 25 staff members, 5 departments', 'Automatic and Hybrid assignment (department, skill, workload)', 'AI answers in the customer chatbot', 'AI routing for unclear and Indian-language tickets', '1,000 AI calls a month included', 'Overdue escalation to heads and admins', 'Employees raise tickets for customers', 'Advanced reports and bulk export']::text[]
WHERE code = 'PROFESSIONAL' AND highlights = ARRAY['Everything in Starter', 'Up to 25 staff members, 5 departments', 'Automatic and Hybrid assignment (department, skill, workload)', 'Customer chatbot with AI answers', 'AI routing for unclear and Indian-language tickets', '1,000 AI calls a month included', 'Overdue escalation to heads and admins', 'Employees raise tickets for customers', 'Advanced reports, bulk import and export']::text[];

-- Enterprise: unlimited → 75 staff (larger teams are arranged with Kalpak)
UPDATE subscription_plans SET limits = jsonb_set(limits::jsonb, '{maxUsers}', '75'::jsonb)
WHERE code = 'ENTERPRISE' AND (limits::jsonb ->> 'maxUsers' IN ('Unlimited', '9999') OR NOT (limits::jsonb ? 'maxUsers'));

UPDATE subscription_plans SET highlights = ARRAY['Everything in Professional', 'Up to 75 staff members, unlimited departments', 'WhatsApp notifications', 'Custom deadlines and escalation rules', '5,000 AI calls a month included']::text[]
WHERE code = 'ENTERPRISE' AND highlights = ARRAY['Everything in Professional', 'Unlimited staff members and departments', 'WhatsApp notifications', 'Custom deadlines and escalation rules', '5,000 AI calls a month included']::text[];

UPDATE subscription_plans SET description = 'For larger service organisations: up to 75 staff, no department limit, WhatsApp alerts and your own escalation rules.'
WHERE code = 'ENTERPRISE' AND description = 'For larger service organisations: no staff or department limits, WhatsApp alerts and your own escalation rules.';
