import { adminPageClass, AdminPageHeader } from "../admin-page";
import { AdminApiConsole } from "./api-console";

export default function AdminApiPage() {
  return (
    <main id="admin-content" className={adminPageClass}>
      <AdminPageHeader title="api" description="apiHint" />
      <AdminApiConsole />
    </main>
  );
}
