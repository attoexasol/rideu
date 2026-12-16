const mockPost = jest.fn();
const mockDelete = jest.fn();

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    post: (...args: unknown[]) => mockPost(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
    get: jest.fn(),
    patch: jest.fn(),
  },
}));

describe('auth0Management.deleteUser', () => {
  const previousEnv = { ...process.env };

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    process.env.AUTH0_DOMAIN = 'example.auth0.com';
    process.env.AUTH0_MANAGEMENT_CLIENT_ID = 'mgmt-client';
    process.env.AUTH0_MANAGEMENT_CLIENT_SECRET = 'mgmt-secret';
    mockPost.mockResolvedValue({
      data: { access_token: 'token', expires_in: 3600, token_type: 'Bearer' },
    });
  });

  afterAll(() => {
    process.env = previousEnv;
  });

  it('treats Auth0 404 as success for idempotent deletion', async () => {
    mockDelete.mockRejectedValue({
      response: { status: 404, data: { message: 'The user does not exist.' } },
    });
    const { auth0Management } = await import('../src/services/auth0Management');
    await expect(auth0Management.deleteUser('auth0|gone')).resolves.toBeUndefined();
    expect(mockDelete).toHaveBeenCalled();
  });

  it('rethrows non-404 Auth0 failures', async () => {
    mockDelete.mockRejectedValue({
      response: { status: 500, data: { message: 'boom' } },
    });
    const { auth0Management } = await import('../src/services/auth0Management');
    await expect(auth0Management.deleteUser('auth0|x')).rejects.toThrow(
      'Failed to delete user from Auth0'
    );
  });
});
