export type DatabaseSchema = {
  post: PostSchema;
  sub_state: SubStateSchema;
  filtered_users: FilteredUsersSchema;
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
