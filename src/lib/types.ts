export type SourceMetadata = { source?: string; creator?: string; creatorUrl?: string; attribution?: string; license?: string; licenseUrl?: string };
export type Item = {
	id: string; description: string; tags: string[]; favorite: boolean; shared: boolean; content_type: string; width: number; height: number;
	ai_state?: string | null; ai_description?: string | null; extracted_text?: string | null; suggested_tags?: string[] | null;
	source_metadata?: SourceMetadata | null;
	/** From the list: a signed R2 URL, or the media route when signing is off. */
	thumbnail_url?: string;
};
export type Collection = { id: string; name: string; hasItem?: boolean };
export type Discovery = { id: string; title: string; thumbnail: string; attribution: string; saved: boolean };
export type Scope = 'library' | 'favorites' | 'shared' | 'collection' | 'discover' | 'reports' | 'activity';
export type Role = 'member' | 'moderator' | 'admin';
export type ReportReason = 'copyright' | 'offensive' | 'personal_info' | 'spam' | 'other';
export type ReportGroup = {
	item: { id: string; content_type: string; width: number; height: number; description: string; tags: string[]; thumbnail_url: string };
	reasons: { reason: ReportReason; count: number }[]; total: number; lastAt: number;
};
export const reportReasonLabels: Record<ReportReason, string> = {
	copyright: 'Copyright', offensive: 'Offensive', personal_info: 'Personal information', spam: 'Spam', other: 'Something else'
};
