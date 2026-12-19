import { z } from 'zod'

export const UserRoleSchema = z.enum(['admin', 'member'])

export const AuthUserSchema = z.object({
  id: z.string().uuid(),
  username: z.string(),
  displayName: z.string(),
  role: UserRoleSchema,
  disabled: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
})

export const UserSessionSchema = z.object({
  id: z.string().uuid(),
  deviceName: z.string(),
  platform: z.string(),
  clientName: z.string(),
  lastUsedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  createdAt: z.string().datetime(),
  isCurrent: z.boolean().default(false)
})

export const AuthStatusResponseSchema = z.object({
  authEnabled: z.boolean(),
  needsSetup: z.boolean(),
  quickConnectEnabled: z.boolean(),
  authenticated: z.boolean(),
  user: AuthUserSchema.nullable()
})

export const DeviceMetadataSchema = z.object({
  deviceName: z.string().trim().min(1).max(80).default('Web Browser'),
  platform: z.string().trim().min(1).max(40).default('web'),
  clientName: z.string().trim().min(1).max(60).default('KotoTV Web')
})

export const SetupAdminRequestSchema = DeviceMetadataSchema.extend({
  username: z
    .string()
    .trim()
    .min(2)
    .max(40)
    .regex(/^[a-zA-Z0-9._-]+$/, 'username must contain only letters, digits, ., _, -'),
  displayName: z.string().trim().min(1).max(80),
  password: z.string().min(8).max(128),
  setupToken: z.string().min(1).max(256).optional()
})

export const LoginRequestSchema = DeviceMetadataSchema.extend({
  username: z.string().trim().min(1).max(40),
  password: z.string().min(1).max(128)
})

export const ChangePasswordRequestSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(8).max(128)
})

export const AuthTokenResponseSchema = z.object({
  token: z.string(),
  user: AuthUserSchema,
  session: UserSessionSchema
})

export const SessionListResponseSchema = z.object({
  sessions: z.array(UserSessionSchema)
})

export const QuickConnectStatusValueSchema = z.enum(['pending', 'authorized', 'consumed', 'expired'])

export const QuickConnectInitiateRequestSchema = DeviceMetadataSchema

export const QuickConnectInitiateResponseSchema = z.object({
  secret: z.string(),
  code: z.string().regex(/^\d{6}$/),
  expiresAt: z.string().datetime()
})

export const QuickConnectStatusRequestSchema = z.object({
  secret: z.string().min(16).max(256)
})

export const QuickConnectStatusResponseSchema = z.object({
  status: QuickConnectStatusValueSchema,
  code: z.string(),
  expiresAt: z.string().datetime(),
  deviceName: z.string(),
  platform: z.string()
})

export const QuickConnectAuthorizeRequestSchema = z.object({
  code: z
    .string()
    .trim()
    .transform((s) => s.replace(/[\s-]/g, ''))
    .pipe(z.string().regex(/^\d{6}$/, 'code must be 6 digits'))
})

export const QuickConnectAuthorizeResponseSchema = z.object({
  authorized: z.literal(true),
  deviceName: z.string(),
  platform: z.string(),
  clientName: z.string()
})

export const QuickConnectExchangeRequestSchema = z.object({
  secret: z.string().min(16)
})

export const CreateUserRequestSchema = z.object({
  username: z
    .string()
    .trim()
    .min(2)
    .max(40)
    .regex(/^[a-zA-Z0-9._-]+$/, 'username must contain only letters, digits, ., _, -'),
  displayName: z.string().trim().min(1).max(80),
  password: z.string().min(8).max(128),
  role: UserRoleSchema.default('member')
})

export const UpdateUserRequestSchema = z.object({
  displayName: z.string().trim().min(1).max(80).optional(),
  password: z.string().min(8).max(128).optional(),
  role: UserRoleSchema.optional(),
  disabled: z.boolean().optional()
})

export const UserListResponseSchema = z.object({
  users: z.array(AuthUserSchema)
})

export type UserRole = z.infer<typeof UserRoleSchema>
export type AuthUser = z.infer<typeof AuthUserSchema>
export type UserSessionDto = z.infer<typeof UserSessionSchema>
export type AuthStatusResponse = z.infer<typeof AuthStatusResponseSchema>
export type AuthTokenResponse = z.infer<typeof AuthTokenResponseSchema>
export type QuickConnectInitiateResponse = z.infer<typeof QuickConnectInitiateResponseSchema>
export type QuickConnectStatusResponse = z.infer<typeof QuickConnectStatusResponseSchema>
export type QuickConnectAuthorizeResponse = z.infer<typeof QuickConnectAuthorizeResponseSchema>
