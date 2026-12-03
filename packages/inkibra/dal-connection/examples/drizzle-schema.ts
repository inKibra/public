/**
 * Drizzle Schema Definitions (Example)
 *
 * This file demonstrates the new defineCollection() fluent API.
 * drizzle-kit will use these exports for push/studio.
 *
 * Usage:
 *   bun db:push    - Push schema to PGlite database (./dev-db)
 *   bun db:studio  - Launch Drizzle Studio at http://localhost:4983
 */

import {
  defineCollection,
  discriminatorByType,
  type ModelBase,
} from '../collection-builder';
import { Index, Key } from '../declarations';

// ============================================================================
// Example Model Types
// ============================================================================

// --- Social Collection Models ---

interface Post extends ModelBase {
  id: string;
  type: 'POST';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  postId: string;
  authorId: string;
  status: 'draft' | 'published' | 'archived';
  title: string;
  content: string;
  tags: string[];
}

interface Comment extends ModelBase {
  id: string;
  type: 'COMMENT';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  commentId: string;
  parentPostId: string;
  authorId: string;
  content: string;
}

interface Reaction extends ModelBase {
  id: string;
  type: 'REACTION';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  targetId: string; // postId or commentId
  targetType: 'POST' | 'COMMENT';
  authorId: string;
  emoji: string;
}

// --- E-Commerce Collection Models ---

interface Customer extends ModelBase {
  id: string;
  type: 'CUSTOMER';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  customerId: string;
  email: string;
  name: string;
  tier: 'basic' | 'premium' | 'vip';
}

interface Order extends ModelBase {
  id: string;
  type: 'ORDER';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  orderId: string;
  customerId: string;
  status: 'pending' | 'processing' | 'shipped' | 'delivered' | 'cancelled';
  total: number;
}

interface OrderItem extends ModelBase {
  id: string;
  type: 'ORDER_ITEM';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  orderId: string;
  productId: string;
  quantity: number;
  price: number;
}

// ============================================================================
// Social Collection
// ============================================================================

/**
 * Social collection: Posts, Comments, Reactions
 *
 * Partitions:
 * - post_partition: Groups posts with their comments and reactions
 * - author_partition: Groups all content by author
 */
export const social = defineCollection('social')
  .addPartition('post_partition', { key: [Key.text()] })
  .addPartition('author_partition', { key: [Key.text()] })

  .addModel('POST', {
    version: 1,
    indexes: {
      byStatus: Index.value({ fields: ['status'] }),
      byTags: Index.array({ fields: ['tags'] }),
      authorTimeline: Index.value({ fields: ['authorId', 'created'] }),
    },
    partitions: {
      post_partition: ['postId'],
      author_partition: ['authorId'],
    },
    discriminator: discriminatorByType<Post>('POST'),
  })

  .addModel('COMMENT', {
    version: 1,
    indexes: {
      authorTimeline: Index.value({ fields: ['authorId', 'created'] }),
    },
    partitions: {
      post_partition: ['parentPostId'],
      author_partition: ['authorId'],
    },
    discriminator: discriminatorByType<Comment>('COMMENT'),
  })

  .addModel('REACTION', {
    version: 1,
    indexes: {
      byTargetType: Index.value({ fields: ['targetType'] }),
      byEmoji: Index.value({ fields: ['emoji'] }),
      authorTimeline: Index.value({ fields: ['authorId', 'created'] }),
    },
    partitions: {
      post_partition: ['targetId'],
      author_partition: ['authorId'],
    },
    discriminator: discriminatorByType<Reaction>('REACTION'),
  })

  .build();

// ============================================================================
// E-Commerce Collection
// ============================================================================

/**
 * E-Commerce collection: Customers, Orders, OrderItems
 *
 * Partitions:
 * - customer_partition: Groups customers with their orders
 * - order_partition: Groups orders with their items
 */
export const ecommerce = defineCollection('ecommerce')
  .addPartition('customer_partition', { key: [Key.text()] })
  .addPartition('order_partition', { key: [Key.text()] })

  .addModel('CUSTOMER', {
    version: 1,
    indexes: {
      byEmail: Index.value({ fields: ['email'] }),
      byTier: Index.value({ fields: ['tier'] }),
    },
    partitions: {
      customer_partition: ['customerId'],
      order_partition: null,
    },
    discriminator: discriminatorByType<Customer>('CUSTOMER'),
  })

  .addModel('ORDER', {
    version: 1,
    indexes: {
      customerOrders: Index.value({ fields: ['customerId', 'created'] }),
      ordersByStatus: Index.value({ fields: ['status', 'created'] }),
    },
    partitions: {
      customer_partition: ['customerId'],
      order_partition: ['orderId'],
    },
    discriminator: discriminatorByType<Order>('ORDER'),
  })

  .addModel('ORDER_ITEM', {
    version: 1,
    indexes: { byProduct: Index.value({ fields: ['productId'] }) },
    partitions: {
      customer_partition: null,
      order_partition: ['orderId'],
    },
    discriminator: discriminatorByType<OrderItem>('ORDER_ITEM'),
  })

  .build();

// ============================================================================
// Export Tables for drizzle-kit
// ============================================================================

export const socialTable = social.table;
export const ecommerceTable = ecommerce.table;

// ============================================================================
// Usage Examples
// ============================================================================

/*
// --- Social Collection Usage ---

await social.initialize(logger, driver);
const socialView = social.bind(driver);

// Get all posts by an author
const authorPosts = await socialView.models.POST.find(logger, {
  filter: { authorId: { operator: Operators.EQUAL, value: 'user_123' } },
  orderBy: { field: 'created', direction: 'DESC' },
});

// Get a complete post/comments/reactions bundle
const postData = await socialView.partition('post_partition').get(
  logger,
  { key: ['post_abc'] },
);

// Get all content by an author
const authorContent = await socialView.partition('author_partition').get(
  logger,
  { key: ['user_123'] },
);

// --- E-Commerce Collection Usage ---

await ecommerce.initialize(logger, driver);
const ecommerceView = ecommerce.bind(driver);

// Get all orders for a customer
const customerOrders = await ecommerceView.models.ORDER.find(logger, {
  filter: { customerId: { operator: Operators.EQUAL, value: 'cust_456' } },
  orderBy: { field: 'created', direction: 'DESC' },
});

// Get customer with all their orders
const customerData = await ecommerceView.partition('customer_partition').get(
  logger,
  { key: ['cust_456'] },
);

// Get order with all its items
const orderData = await ecommerceView.partition('order_partition').get(
  logger,
  { key: ['order_789'] },
);

// Find pending orders
const pendingOrders = await ecommerceView.models.ORDER.find(logger, {
  filter: { status: { operator: Operators.EQUAL, value: 'pending' } },
  limit: 50,
});
*/
