import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { DeleteObjectsCommand, ListObjectVersionsCommand, S3Client } from '@aws-sdk/client-s3';

const rafflesTable = process.env.RAFFLES_TABLE;
const appConfigTable = process.env.APP_CONFIG_TABLE;
const auditEventsTable = process.env.AUDIT_EVENTS_TABLE;
const completionIndex = process.env.COMPLETION_INDEX || 'RafflesByCompletionIndex';
const publicRafflesIndex = process.env.PUBLIC_RAFFLES_INDEX || 'PublicRafflesIndex';
const mediaCleanupIndex = process.env.MEDIA_CLEANUP_INDEX || 'RafflesByMediaCleanupIndex';
const raffleImagesBucket = process.env.RAFFLE_IMAGES_BUCKET;
const defaultDelayDays = 30;
const pageSize = 100;
const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});

function raffleMediaObjectKey(value) {
  if (typeof value !== 'string') return '';
  try {
    const path = new URL(value).pathname;
    return /^\/raffle-images\/[0-9a-f-]{36}\.(avif|jpg|png|webp|mp4|webm)$/i.test(path)
      ? path.slice(1)
      : '';
  } catch {
    return '';
  }
}

function raffleMediaKeys(raffle) {
  const urls = [raffle?.image, ...(Array.isArray(raffle?.media) ? raffle.media.map((item) => item?.url) : [])];
  const keys = urls.map(raffleMediaObjectKey).filter(Boolean);
  if (Array.isArray(raffle?.retiredMediaKeys)) {
    keys.push(...raffle.retiredMediaKeys.filter((key) => typeof key === 'string'
      && /^raffle-images\/[0-9a-f-]{36}\.(avif|jpg|png|webp|mp4|webm)$/i.test(key)));
  }
  return [...new Set(keys)];
}

async function deleteAllObjectVersions(key) {
  let keyMarker;
  let versionIdMarker;
  do {
    const page = await s3.send(new ListObjectVersionsCommand({
      Bucket: raffleImagesBucket,
      Prefix: key,
      ...(keyMarker ? { KeyMarker: keyMarker } : {}),
      ...(versionIdMarker ? { VersionIdMarker: versionIdMarker } : {}),
    }));
    const objects = [...(page.Versions || []), ...(page.DeleteMarkers || [])]
      .filter((item) => item.Key === key && item.VersionId !== undefined)
      .map(({ Key, VersionId }) => ({ Key, VersionId }));
    if (objects.length) {
      const deleted = await s3.send(new DeleteObjectsCommand({
        Bucket: raffleImagesBucket,
        Delete: { Objects: objects, Quiet: true },
      }));
      if (deleted.Errors?.length) throw new Error(`Could not delete every S3 version for ${key}.`);
    }
    keyMarker = page.NextKeyMarker;
    versionIdMarker = page.NextVersionIdMarker;
  } while (page.IsTruncated);
}

async function cleanupCompletedRaffleMedia(raffle) {
  if (!raffleImagesBucket) throw new Error('Missing RAFFLE_IMAGES_BUCKET configuration.');
  const keys = Array.isArray(raffle.mediaCleanupKeys)
    ? raffle.mediaCleanupKeys.filter((key) => typeof key === 'string'
      && /^raffle-images\/[0-9a-f-]{36}\.(avif|jpg|png|webp|mp4|webm)$/i.test(key))
    : raffleMediaKeys(raffle);
  await Promise.all([...new Set(keys)].map(deleteAllObjectVersions));
  try {
    await dynamo.send(new UpdateCommand({
      TableName: rafflesTable,
      Key: { raffleId: raffle.raffleId },
      UpdateExpression: 'REMOVE #image, #imageAlt, #media, #featuredMediaIndex, #retiredMediaKeys, #mediaCleanupKeys, #mediaCleanupStatus, #mediaCleanupCreatedAt',
      ConditionExpression: '#status = :completed AND #mediaCleanupStatus = :pending',
      ExpressionAttributeNames: {
        '#image': 'image',
        '#imageAlt': 'imageAlt',
        '#media': 'media',
        '#featuredMediaIndex': 'featuredMediaIndex',
        '#retiredMediaKeys': 'retiredMediaKeys',
        '#mediaCleanupKeys': 'mediaCleanupKeys',
        '#mediaCleanupStatus': 'mediaCleanupStatus',
        '#mediaCleanupCreatedAt': 'mediaCleanupCreatedAt',
        '#status': 'status',
      },
      ExpressionAttributeValues: { ':completed': 'COMPLETED', ':pending': 'PENDING' },
    }));
  } catch (error) {
    if (error?.name !== 'ConditionalCheckFailedException') throw error;
  }
}

function settingsDelayDays(value) {
  const days = Number(value);
  return Number.isInteger(days) && days >= 1 && days <= 365 ? days : defaultDelayDays;
}

async function getDelayDays(organizerSub, cache) {
  if (!organizerSub) return defaultDelayDays;
  if (cache.has(organizerSub)) return cache.get(organizerSub);
  const result = await dynamo.send(new GetCommand({
    TableName: appConfigTable,
    Key: { configKey: `ORGANIZER_SETTINGS#${organizerSub}` },
    ConsistentRead: true,
  }));
  const days = settingsDelayDays(result.Item?.completionDelayDays);
  cache.set(organizerSub, days);
  return days;
}

function epochForDraw(raffle) {
  const drawnAt = raffle.drawResult?.drawnAt || raffle.updatedAt || raffle.createdAt;
  const epoch = Math.floor(new Date(drawnAt || '').getTime() / 1000);
  return Number.isSafeInteger(epoch) && epoch > 0 ? epoch : Math.floor(Date.now() / 1000);
}

async function completeRaffle(raffle, now, nowEpoch) {
  const auditId = randomUUID();
  const completedAt = new Date(now).toISOString();
  await dynamo.send(new TransactWriteCommand({
    TransactItems: [
      {
        Update: {
          TableName: rafflesTable,
          Key: { raffleId: raffle.raffleId },
          UpdateExpression: 'SET #status = :completed, #featured = :false, #completedAt = :completedAt, #updatedAt = :completedAt, #mediaCleanupStatus = :cleanupPending, #mediaCleanupCreatedAt = :completedAt, #mediaCleanupKeys = :mediaCleanupKeys REMOVE #publicStatus, #featuredStatus, #completionStatus, #completionAtEpoch',
          ConditionExpression: '#organizerSub = :organizerSub AND #status = :drawn AND #completionStatus = :pending AND #completionAtEpoch <= :nowEpoch',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#featured': 'featured',
            '#completedAt': 'completedAt',
            '#updatedAt': 'updatedAt',
            '#publicStatus': 'publicStatus',
            '#featuredStatus': 'featuredStatus',
            '#completionStatus': 'completionStatus',
            '#completionAtEpoch': 'completionAtEpoch',
            '#organizerSub': 'organizerSub',
            '#mediaCleanupStatus': 'mediaCleanupStatus',
            '#mediaCleanupCreatedAt': 'mediaCleanupCreatedAt',
            '#mediaCleanupKeys': 'mediaCleanupKeys',
          },
          ExpressionAttributeValues: {
            ':completed': 'COMPLETED',
            ':false': false,
            ':completedAt': completedAt,
            ':organizerSub': raffle.organizerSub,
            ':drawn': 'DRAWN',
            ':pending': 'PENDING',
            ':nowEpoch': nowEpoch,
            ':cleanupPending': 'PENDING',
            ':mediaCleanupKeys': raffleMediaKeys(raffle),
          },
        },
      },
      {
        Put: {
          TableName: auditEventsTable,
          Item: {
            auditId,
            organizerSub: raffle.organizerSub,
            actor: 'Sistema',
            action: 'RAFFLE_COMPLETED',
            raffleId: raffle.raffleId,
            raffleTitle: raffle.title || '',
            occurredAt: completedAt,
            details: { drawnAt: raffle.drawResult?.drawnAt || '', completedByRule: true },
          },
          ConditionExpression: 'attribute_not_exists(auditId)',
        },
      },
    ],
  }));
  await cleanupCompletedRaffleMedia({ ...raffle, mediaCleanupKeys: raffleMediaKeys(raffle) });
}

async function scheduleLegacyDrawnRaffle(raffle, now, nowEpoch, cache) {
  const days = await getDelayDays(raffle.organizerSub, cache);
  const completionAtEpoch = epochForDraw(raffle) + days * 24 * 60 * 60;
  if (completionAtEpoch <= nowEpoch) {
    await dynamo.send(new UpdateCommand({
      TableName: rafflesTable,
      Key: { raffleId: raffle.raffleId },
      UpdateExpression: 'SET #completionStatus = :pending, #completionAtEpoch = :completionAtEpoch',
      ConditionExpression: '#status = :drawn AND attribute_not_exists(#completionAtEpoch)',
      ExpressionAttributeNames: {
        '#completionStatus': 'completionStatus',
        '#completionAtEpoch': 'completionAtEpoch',
        '#status': 'status',
      },
      ExpressionAttributeValues: {
        ':pending': 'PENDING',
        ':completionAtEpoch': completionAtEpoch,
        ':drawn': 'DRAWN',
      },
    }));
    await completeRaffle({ ...raffle, completionStatus: 'PENDING', completionAtEpoch }, now, nowEpoch);
    return 'completed';
  }

  await dynamo.send(new UpdateCommand({
    TableName: rafflesTable,
    Key: { raffleId: raffle.raffleId },
    UpdateExpression: 'SET #completionStatus = :pending, #completionAtEpoch = :completionAtEpoch',
    ConditionExpression: '#status = :drawn AND attribute_not_exists(#completionAtEpoch)',
    ExpressionAttributeNames: {
      '#completionStatus': 'completionStatus',
      '#completionAtEpoch': 'completionAtEpoch',
      '#status': 'status',
    },
    ExpressionAttributeValues: {
      ':pending': 'PENDING',
      ':completionAtEpoch': completionAtEpoch,
      ':drawn': 'DRAWN',
    },
  }));
  return 'scheduled';
}

async function queryIndex(indexName, partitionName, partitionValue, dueEpoch) {
  const items = [];
  let exclusiveStartKey;
  do {
    const result = await dynamo.send(new QueryCommand({
      TableName: rafflesTable,
      IndexName: indexName,
      KeyConditionExpression: dueEpoch === undefined
        ? '#partition = :partition'
        : '#partition = :partition AND #completionAtEpoch <= :nowEpoch',
      ExpressionAttributeNames: {
        '#partition': partitionName,
        ...(dueEpoch === undefined ? {} : { '#completionAtEpoch': 'completionAtEpoch' }),
      },
      ExpressionAttributeValues: {
        ':partition': partitionValue,
        ...(dueEpoch === undefined ? {} : { ':nowEpoch': dueEpoch }),
      },
      Limit: pageSize,
      ExclusiveStartKey: exclusiveStartKey,
    }));
    items.push(...(result.Items || []));
    exclusiveStartKey = result.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return items;
}

export const handler = async () => {
  if (!rafflesTable || !appConfigTable || !auditEventsTable || !raffleImagesBucket) {
    throw new Error('Missing raffle completion configuration.');
  }
  const nowEpoch = Math.floor(Date.now() / 1000);
  const now = new Date(nowEpoch * 1000).toISOString();
  const settingsCache = new Map();
  const mediaPending = await queryIndex(mediaCleanupIndex, 'mediaCleanupStatus', 'PENDING');
  for (const raffle of mediaPending) await cleanupCompletedRaffleMedia(raffle);
  const dueRaffles = await queryIndex(completionIndex, 'completionStatus', 'PENDING', nowEpoch);
  const dueIds = new Set(dueRaffles.map((raffle) => raffle.raffleId));
  let completed = 0;
  for (const raffle of dueRaffles) {
    try {
      await completeRaffle(raffle, now, nowEpoch);
      completed += 1;
    } catch (error) {
      if (error?.name !== 'TransactionCanceledException' && error?.name !== 'TransactionConflictException') throw error;
    }
  }

  const publicDrawnRaffles = await queryIndex(publicRafflesIndex, 'publicStatus', 'DRAWN');
  let scheduled = 0;
  for (const raffle of publicDrawnRaffles) {
    if (raffle.status !== 'DRAWN' || raffle.publicStatus !== 'DRAWN'
      || typeof raffle.organizerSub !== 'string' || !raffle.organizerSub
      || dueIds.has(raffle.raffleId) || raffle.completionAtEpoch !== undefined) continue;
    try {
      const outcome = await scheduleLegacyDrawnRaffle(raffle, now, nowEpoch, settingsCache);
      if (outcome === 'scheduled') scheduled += 1;
      else if (outcome === 'completed') completed += 1;
    } catch (error) {
      if (error?.name !== 'ConditionalCheckFailedException'
        && error?.name !== 'TransactionCanceledException'
        && error?.name !== 'TransactionConflictException') throw error;
    }
  }

  console.info('Drawn raffle lifecycle processed.', { due: dueRaffles.length, completed, scheduled });
  return { due: dueRaffles.length, completed, scheduled };
};
