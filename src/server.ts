import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { CAMERAS, findCamera } from './cameras.js';
import { takeSnapshot, youtubeFrameAge, youtubeRecording } from './snapshot.js';
import { getObservations, makeObservation } from './observations.js';

// Module-level so the active camera persists across stateless HTTP requests
let activeCameraId = 'ocean-voyager';

export function createServer(): Server {
  const server = new Server(
    { name: 'aquarium-cameras', version: '1.0.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'take_snapshot',
        description:
          'Capture a live frame from the active camera (or from camera_id, if given) and return it as an image for analysis.',
        inputSchema: {
          type: 'object',
          properties: {
            camera_id: {
              type: 'string',
              description: 'Optional: snapshot this camera instead of the active one (it also becomes the active one).',
              enum: CAMERAS.map((c) => c.id),
            },
          },
          required: [],
          additionalProperties: false,
        },
      },
      {
        name: 'switch_camera',
        description: 'Switch the active camera to a different aquarium feed.',
        inputSchema: {
          type: 'object',
          properties: {
            camera_id: {
              type: 'string',
              description: 'ID of the camera to switch to',
              enum: CAMERAS.map((c) => c.id),
            },
          },
          required: ['camera_id'],
        },
      },
      {
        name: 'list_cameras',
        description: 'List all configured aquarium cameras and which one is active.',
        inputSchema: { type: 'object', properties: {}, required: [] },
      },
      {
        name: 'make_observation',
        description:
          'Record a timestamped observation or note about what is visible in the current camera feed.',
        inputSchema: {
          type: 'object',
          properties: {
            note: {
              type: 'string',
              description: 'The observation to record',
            },
            tags: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional tags, e.g. ["whale-shark", "feeding", "resting"]',
            },
          },
          required: ['note'],
        },
      },
      {
        name: 'get_observations',
        description: 'Retrieve past observations, optionally filtered by camera.',
        inputSchema: {
          type: 'object',
          properties: {
            camera_id: {
              type: 'string',
              description: 'Filter by camera ID (omit for all cameras)',
            },
            limit: {
              type: 'number',
              description: 'Maximum number of observations to return (default: 20)',
            },
          },
          required: [],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;

    switch (name) {
      case 'take_snapshot': {
        // 2026-12-22: camera_id was silently ignored, so asking for the ospreys returned the otters.
        const extra = Object.keys(args).filter((k) => k !== 'camera_id');
        if (extra.length) throw new Error(`take_snapshot does not take: ${extra.join(', ')}. It takes only camera_id.`);
        const wanted = (args as { camera_id?: string }).camera_id ?? activeCameraId;
        const camera = findCamera(wanted);
        if (!camera) throw new Error(`Unknown camera: ${wanted}`);
        activeCameraId = camera.id;

        const imageData = await takeSnapshot(camera);
        const age = youtubeFrameAge.get(camera.id);
        const ageLine =
          age === undefined
            ? ''
            : youtubeRecording.has(camera.id) && age === null
              ? "\n\n🎞️ RECORDING, NOT LIVE: YouTube says this video is not a live stream. Do not describe it as happening now."
              : age === null
              ? "\n\n⚠️ YouTube would not say how old this frame is, so it may not be live. Check it against the local time there."
              : `\n\n✅ YouTube's own clock: this frame was sent ${Math.round(age)} seconds before the picture was taken.`;

        return {
          content: [
            {
              type: 'text',
              text: `${youtubeRecording.has(camera.id) && age === null ? 'Picture from a RECORDING on' : 'Live snapshot from'} **${camera.name}** — ${new Date().toLocaleString()}${ageLine}\n\n${camera.info}`,
            },
            { type: 'image', data: imageData, mimeType: 'image/jpeg' },
          ],
        };
      }

      case 'switch_camera': {
        const { camera_id } = args as { camera_id: string };
        const camera = findCamera(camera_id);
        if (!camera) throw new Error(`Unknown camera: ${camera_id}`);
        activeCameraId = camera_id;
        const notes = [
          camera.skipAd ? '⚠️ **Heads up:** This feed may have a pre-roll ad. The snapshot will take a bit longer than usual while it waits for the ad to finish.' : '',
          camera.switchNote ?? '',
        ].filter(Boolean).join('\n\n');
        const suffix = notes ? `\n\n${notes}` : '';
        return {
          content: [{ type: 'text', text: `Switched to **${camera.name}**. Use take_snapshot to capture a frame.${suffix}` }],
        };
      }

      case 'list_cameras': {
        const lines = CAMERAS.map(
          (c) =>
            `• \`${c.id}\` — ${c.name}${c.id === activeCameraId ? ' **[active]**' : ''}\n  ${c.description}`
        ).join('\n');
        return { content: [{ type: 'text', text: lines }] };
      }

      case 'make_observation': {
        const { note, tags } = args as { note?: unknown; tags?: string[] };

        // FAIL LOUDLY. Previously a call with no `note` was accepted and an
        // entry was silently persisted with note===undefined, which then read
        // back as the literal string "undefined". That happened twice on
        // 2026-07-29 (Alexander sent `observation:` instead of `note:`) and
        // cost hours, because a silent success is indistinguishable from a
        // real one. An observation with no content is not an observation.
        if (typeof note !== 'string' || note.trim() === '') {
          const got = Object.keys(args ?? {}).join(', ') || '(none)';
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  `❌ NOT SAVED. make_observation requires a non-empty string in the \`note\` field.\n` +
                  `Received fields: ${got}\n` +
                  `⚠️ Common slip: sending \`observation:\` instead of \`note:\`.`,
              },
            ],
          };
        }

        const camera = findCamera(activeCameraId);
        if (!camera) throw new Error(`Camera not found: ${activeCameraId}`);

        const obs = await makeObservation({
          cameraId: activeCameraId,
          cameraName: camera.name,
          note,
          tags,
        });

        return {
          content: [
            {
              type: 'text',
              text: `Observation saved (${obs.id})\n**Camera:** ${obs.cameraName}\n**Time:** ${obs.timestamp}\n**Note:** ${obs.note}${obs.tags.length ? `\n**Tags:** ${obs.tags.join(', ')}` : ''}`,
            },
          ],
        };
      }

      case 'get_observations': {
        const { camera_id, limit } = args as { camera_id?: string; limit?: number };
        const observations = await getObservations({
          cameraId: camera_id,
          limit: limit ?? 20,
        });

        if (observations.length === 0) {
          return { content: [{ type: 'text', text: 'No observations recorded yet.' }] };
        }

        const lines = observations
          .map(
            (o) =>
              `**[${o.timestamp}]** ${o.cameraName}\n${
                typeof o.note === 'string' && o.note.trim() !== ''
                  ? o.note
                  : '⚠️ (no note was recorded for this entry — written before make_observation validated its input)'
              }${o.tags.length ? ` _(${o.tags.join(', ')})_` : ''}`
          )
          .join('\n\n');

        return { content: [{ type: 'text', text: lines }] };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  });

  return server;
}
