import typia from 'typia/lib/module';
import type { Post, PostV1, Comment } from './collection-builder.test';

export const isPost = typia.createIs<Post>();
export const isPostV1 = typia.createIs<PostV1>();
export const isComment = typia.createIs<Comment>();
