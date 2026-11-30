import {z} from 'zod';
import {productPanelLiveReadItemSchema} from './panel-host';

export const APP_BRIDGE_CHANNEL='ontomato-app-v2';

/**
 * What an app frame reports about its page: `{page, selection}`, the shape every published app and every workspace
 * pinned to an older SDK version sends. It is a wire format, so it stays as it is; the shell completes it into the one
 * `PageContext` with the frame's own address, at that single boundary.
 */
export const appBridgePageContextSchema=z.object({page:z.string().trim().min(1).max(500),selection:z.object({className:z.string().min(1).max(200),primaryKey:z.string().min(1).max(1000),name:z.string().min(1).max(500)}).strict().nullable()}).strict();
export const appBridgeRequestSchema=z.object({channel:z.literal(APP_BRIDGE_CHANNEL),id:z.string().min(1).max(100),operation:z.enum(['initialize','request','cancel','live-read-complete','navigate','pageContext','authFailure','invalidate']),payload:z.unknown()}).strict();
export const appBridgeCancelSchema=z.object({requestId:z.string().min(1).max(100)}).strict();
export const appBridgeLiveReadCompleteSchema = productPanelLiveReadItemSchema.pick({memberPath:true,position:true}).extend({
  requestId: appBridgeCancelSchema.shape.requestId,
  index: z.number().int().nonnegative(),
  error: z.string().optional(),
}).strict();
export type AppBridgeLiveReadComplete = z.infer<typeof appBridgeLiveReadCompleteSchema>;
export type AppBridgeRequest=z.infer<typeof appBridgeRequestSchema>;
export interface AppBridgeResponse {channel:typeof APP_BRIDGE_CHANNEL;id:string;result?:unknown;error?:string}
export const appBridgeHttpSchema=z.object({path:z.string().max(4000),service:z.string(),method:z.enum(['GET','POST','PUT','DELETE']),headers:z.array(z.tuple([z.string(),z.string()])),body:z.unknown()}).strict();
export const appBridgePathSchema=z.string().max(2000);
export const appBridgeAuthStatusSchema=z.union([z.literal(401),z.literal(402)]);
export const appBridgeInvalidationSchema=z.object({actionId:z.string(),objectTypes:z.array(z.string())}).strict();
