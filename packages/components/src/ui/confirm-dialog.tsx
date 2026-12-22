import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./alert-dialog";
import { useTranslation } from "@bitsentry-ce/i18n";

interface ConfirmDialogProps {
  title: string;
  description: string;
  action: string;
  onConfirm: () => void;
  onClose: () => void;
}

/** Asks before something is removed for good. Render it only while there is something to ask about. */
export function ConfirmDialog({ title, description, action, onConfirm, onClose }: ConfirmDialogProps) {
  const { t } = useTranslation();
  return (
    <AlertDialog open onOpenChange={onClose}>
      <AlertDialogContent className="[overflow-wrap:anywhere]">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.actions.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            onClick={onConfirm}
            className="border border-destructive/30 bg-background text-destructive hover:bg-destructive/10 hover:text-destructive"
          >
            {action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
