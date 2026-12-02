import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AssignCustomerUserDto } from '../src/modules/customers/dto/customer.dto';

describe('AssignCustomerUserDto (portal user form)', () => {
  it('accepts a form where optional fields were left blank', async () => {
    const dto = plainToInstance(AssignCustomerUserDto, {
      email: 'janhvi@vit.edu',
      fullName: 'Janhvi Pagare',
      phone: '',
      branchId: '',
      roleTitle: 'Customer Portal User',
    });
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.phone).toBeUndefined();
  });

  it('still rejects a phone number that is too short', async () => {
    const dto = plainToInstance(AssignCustomerUserDto, { email: 'janhvi@vit.edu', phone: '12' });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'phone')).toBe(true);
  });
});
