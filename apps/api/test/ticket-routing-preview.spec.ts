import { TicketRoutingPreviewService } from '../src/modules/tickets/ticket-routing-preview.service';

const ELEC = { id: 'd-elec', name: 'Electrical', code: 'ELEC', routingKeywords: ['tripping'] };
const SALES = { id: 'd-sales', name: 'Sales', code: 'SALES', routingKeywords: [] as string[] };

function setup(opts: { policy?: any; strategy?: string; pick?: any; candidateCount?: number } = {}) {
  const prisma: any = {
    tenantPolicy: { findUnique: jest.fn().mockResolvedValue(opts.policy ?? null) },
    department: {
      findMany: jest.fn().mockResolvedValue([
        { ...ELEC, headUser: { fullName: 'Asha Head' } },
        { ...SALES, headUser: null },
      ]),
    },
    product: {
      findMany: jest.fn().mockResolvedValue([{ id: 'p1', name: 'Drive', modelNumber: 'VFD-200', departmentId: 'd-elec' }]),
    },
    employeeProfile: {
      findMany: jest.fn().mockResolvedValue([
        { departmentId: 'd-elec', isAvailable: true },
        { departmentId: 'd-elec', isAvailable: false },
      ]),
    },
    user: { findUnique: jest.fn().mockResolvedValue({ fullName: 'Ravi Tech' }) },
  };
  const assignment: any = {
    effectiveStrategy: jest.fn().mockResolvedValue(opts.strategy ?? opts.policy?.assignmentStrategy ?? 'MANUAL_DEPT_HEAD'),
    findBestAssignee: jest.fn().mockResolvedValue({ pick: opts.pick ?? null, candidateCount: opts.candidateCount ?? 0 }),
  };
  return { svc: new TicketRoutingPreviewService(prisma, assignment), prisma, assignment };
}

describe('Ticket routing preview', () => {
  it('runs the real classifier: product model wins, priority and deadline follow', async () => {
    const { svc } = setup();
    const r = await svc.preview('t1', 'VFD-200 tripping again, line stopped');
    expect(r.department).toEqual({ id: 'd-elec', name: 'Electrical' });
    expect(r.departmentSource).toBe('MATCHED');
    expect(r.reason).toContain('VFD-200');
    expect(r.priority).toBe('CRITICAL');
    expect(r.deadlineHours).toBe(4);
    expect(r.headAfterHours).toBe(2);
    expect(r.adminsAfterHours).toBe(4);
  });

  it('manual mode: the ticket waits for the department head, nobody is picked', async () => {
    const { svc, assignment } = setup();
    const r = await svc.preview('t1', 'VFD-200 tripping');
    expect(r.assignee).toBeNull();
    expect(r.assignmentNote).toMatch(/queue/);
    expect(assignment.findBestAssignee).not.toHaveBeenCalled();
  });

  it('auto mode: shows the technician the engine would pick', async () => {
    const { svc } = setup({
      policy: { assignmentStrategy: 'AUTO_SKILLS' },
      pick: { userId: 'u1', matchedSkill: 'vfd', openTickets: 1 },
    });
    const r = await svc.preview('t1', 'VFD-200 tripping');
    expect(r.assignee).toEqual({ name: 'Ravi Tech', matchedSkill: 'vfd', openTickets: 1 });
  });

  it('says when the plan blocks automatic assignment', async () => {
    const { svc } = setup({ policy: { assignmentStrategy: 'AUTO_SKILLS' }, strategy: 'MANUAL_DEPT_HEAD' });
    const r = await svc.preview('t1', 'VFD-200 tripping');
    expect(r.assignmentNote).toMatch(/plan/);
  });

  it('falls back to the default department when nothing matches', async () => {
    const { svc } = setup({ policy: { defaultDepartmentId: 'd-sales' } });
    const r = await svc.preview('t1', 'hello there');
    expect(r.department?.name).toBe('Sales');
    expect(r.departmentSource).toBe('DEFAULT');
    expect(r.priority).toBe('MEDIUM');
  });

  it('with automatic routing off, only the default department is used', async () => {
    const { svc } = setup({ policy: { autoRouting: false, defaultDepartmentId: 'd-sales' } });
    const r = await svc.preview('t1', 'VFD-200 tripping, line stopped');
    expect(r.department?.name).toBe('Sales');
    expect(r.priority).toBe('MEDIUM');
  });

  it('no match and no default: nobody gets it and admins are alerted', async () => {
    const { svc } = setup();
    const r = await svc.preview('t1', 'hello there');
    expect(r.department).toBeNull();
    expect(r.assignmentNote).toMatch(/admins/);
  });

  it('hybrid: a confident match is auto-assigned, a weak one goes to the head', async () => {
    const sure = setup({ policy: { assignmentStrategy: 'HYBRID' }, pick: { userId: 'u1', matchedSkill: null, openTickets: 0 } });
    const r1 = await sure.svc.preview('t1', 'VFD-200 noise');
    expect(r1).toMatchObject({ confidence: 90, method: 'MODEL', decision: 'AUTO' });

    const weak = setup({ policy: { assignmentStrategy: 'HYBRID', defaultDepartmentId: 'd-sales' } });
    const r2 = await weak.svc.preview('t1', 'hello there');
    expect(r2).toMatchObject({ confidence: 10, method: 'DEFAULT', decision: 'HEAD' });
    expect(r2.assignmentNote).toMatch(/head decides/);
    expect(weak.assignment.findBestAssignee).not.toHaveBeenCalled();
  });

  it('overview lists departments with keywords, products and technicians', async () => {
    const { svc } = setup({ policy: { defaultDepartmentId: 'd-elec', escalationEnabled: false } });
    const o = await svc.overview('t1');
    expect(o.defaultDepartmentName).toBe('Electrical');
    const elec = o.departments.find((d) => d.id === 'd-elec')!;
    expect(elec.headName).toBe('Asha Head');
    expect(elec.keywords).toEqual(['tripping']);
    expect(elec.products).toEqual([{ name: 'Drive', modelNumber: 'VFD-200' }]);
    expect(elec.technicians).toBe(2);
    expect(elec.availableTechnicians).toBe(1);
    expect(o.deadlines[0]).toEqual({ priority: 'CRITICAL', hours: 4, headAfterHours: null, adminsAfterHours: null });
  });
});
