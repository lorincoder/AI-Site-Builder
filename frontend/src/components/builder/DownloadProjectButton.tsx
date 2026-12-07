import { useRef, useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { errorDetail } from '@/lib/agent';
import { downloadProject } from '@/lib/project-download';

interface DownloadProjectButtonProps {
  projectId: number;
  disabled: boolean;
}

export function DownloadProjectButton({ projectId, disabled }: DownloadProjectButtonProps) {
  const [isDownloading, setIsDownloading] = useState(false);
  const downloadingRef = useRef(false);
  const toastId = `project-download-${projectId}`;

  const handleDownload = async () => {
    if (disabled || downloadingRef.current) return;

    downloadingRef.current = true;
    setIsDownloading(true);

    try {
      await downloadProject(projectId);
      toast.dismiss(toastId);
    } catch (error) {
      const detail: unknown = errorDetail(error);
      toast.error('下载源码失败', {
        id: toastId,
        description: typeof detail === 'string' ? detail : '请稍后重试',
      });
    } finally {
      downloadingRef.current = false;
      setIsDownloading(false);
    }
  };

  return (
    <Button
      aria-busy={isDownloading}
      className="shrink-0"
      disabled={disabled || isDownloading}
      onClick={handleDownload}
      size="sm"
      type="button"
      variant="secondary"
    >
      {isDownloading ? (
        <Loader2 aria-hidden="true" className="motion-safe:animate-spin" />
      ) : (
        <Download aria-hidden="true" />
      )}
      {isDownloading ? '正在打包' : '下载源码'}
    </Button>
  );
}
