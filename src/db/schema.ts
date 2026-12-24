import { Generated, GeneratedAlways, JSONColumnType } from 'kysely';
import { AccountFacts } from '../spam/model';

export type DatabaseSchema = {
  post: PostSchema;
  sub_state: SubStateSchema;
  notified_users: NotifiedUsersSchema;
  filtered_users: FilteredUsersSchema;
  spam_reviews: SpamReviewsSchema;
};

export type PostSchema = {
  uri: string;
  author: string;
  timestamp: string;
  replyTo?: string;
  language: string;
};

export type FilteredUsersSchema = {
  did: string;
};

export type SubStateSchema = {
  service: string;
  cursor: string;
};

export type NotifiedUsersSchema = {
  did: string;
  notifiedAt: GeneratedAlways<Date>;
};

export type SpamDecision = 'spam' | 'not_spam';

export type SpamReviewsSchema = {
  did: string;
  token: string;
  checkedPostCount: number;
  score: number;
  facts: JSONColumnType<AccountFacts>;
  notifiedAt: Date | null;
  decision: SpamDecision | null;
  decidedAt: Date | null;
  isRandomNewAccount: Generated<boolean>;
};
