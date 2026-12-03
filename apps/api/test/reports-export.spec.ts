import { ReportsService, toCsv } from '../src/modules/reports/reports.service';

describe('CSV export', () => {
  it('opens safely in Excel: formulas from customer text are neutralised, quotes escaped, UTF-8 BOM', () => {
    const csv = toCsv(['Title', 'Count'], [['=HYPERLINK("http://evil","click")', 3], ['Printer "jam" ₹500', null], ['-2+3', 0], ['@SUM(A1)', '']]);
    expect(csv.startsWith('﻿')).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toBe('"Title","Count"');
    expect(lines[1]).toBe(`"'=HYPERLINK(""http://evil"",""click"")",3`);
    expect(lines[2]).toBe('"Printer ""jam"" ₹500",""');
    expect(lines[3]).toBe(`"'-2+3",0`);
    expect(lines[4]).toBe(`"'@SUM(A1)",""`);
  });
});

describe('Engineer performance export', () => {
  const h = (n: number) => new Date(Date.UTC(2026, 11, 1, n));
  it('counts workload, speed, on-time % and ratings per engineer', async () => {
    const rahul = { id: 'r', fullName: 'Rahul', email: 'r@x.com' };
    const prisma: any = {
      serviceTicket: {
        findMany: jest.fn().mockResolvedValue([
          { status: 'CLOSED', createdAt: h(0), dueAt: h(10), resolvedAt: h(4), closedAt: h(5), satisfactionScore: 5, assignedTo: rahul, department: { name: 'IT' } },
          { status: 'RESOLVED', createdAt: h(0), dueAt: h(2), resolvedAt: h(6), closedAt: null, satisfactionScore: 3, assignedTo: rahul, department: { name: 'IT' } },
          { status: 'IN_PROGRESS', createdAt: h(0), dueAt: h(9), resolvedAt: null, closedAt: null, satisfactionScore: null, assignedTo: rahul, department: null },
        ]),
      },
    };
    const svc = new ReportsService(prisma);
    const csv = await svc.exportEngineerPerformanceCsv('t1', {});
    expect(prisma.serviceTicket.findMany.mock.calls[0][0].where).toMatchObject({ tenantId: 't1', deletedAt: null });
    const row = csv.slice(1).split('\r\n')[1];
    // name, email, depts, assigned, open, done, avg hours (4,6 → 5), on-time 1/2 → 50, ratings 2, avg 4
    expect(row).toBe('"Rahul","r@x.com","IT",3,1,2,5,50,2,4');
  });
});
