import { contextBridge, ipcRenderer } from 'electron';

export const VIDEO_WORKER_READY_CHANNEL = 'tidehand:video-worker:ready';
export const VIDEO_WORKER_JOB_CHANNEL = 'tidehand:video-worker:job';
export const VIDEO_WORKER_RESULT_CHANNEL = 'tidehand:video-worker:result';

contextBridge.exposeInMainWorld('tidehandVideoWorker', {
  notifyReady() {
    ipcRenderer.send(VIDEO_WORKER_READY_CHANNEL);
  },
  onJob(handler: (job: unknown) => void) {
    ipcRenderer.on(VIDEO_WORKER_JOB_CHANNEL, (_event, job) => {
      handler(job);
    });
  },
  sendResult(result: unknown) {
    ipcRenderer.send(VIDEO_WORKER_RESULT_CHANNEL, result);
  },
});
