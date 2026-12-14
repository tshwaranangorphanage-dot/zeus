import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from './context/AuthContext.jsx';
import Layout from './pages/Layout.jsx';
import Landing from './pages/Landing.jsx';
import Login from './pages/Login.jsx';
import Inbox from './pages/Inbox.jsx';
import MyChats from './pages/MyChats.jsx';
import Agents from './pages/Agents.jsx';
import Channels from './pages/Channels.jsx';
import KnowledgeBase from './pages/KnowledgeBase.jsx';
import Reports from './pages/Reports.jsx';
import WhatsAppBulk from './pages/WhatsAppBulk.jsx';
import About from './pages/About.jsx';

function Protected({ children }) {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (!user) return <Navigate to="/login" replace />;
  return children;
}

// Agents do not have access to /agents and /channels - only admins/owners do.
function StaffOnly({ children }) {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (!user) return <Navigate to="/login" replace />;
  if (user.role === 'agent') return <Navigate to="/my-chats" replace />;
  return children;
}

// Some settings are owner-only. Admins and agents must not even see them.
function OwnerOnly({ children }) {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (!user) return <Navigate to="/login" replace />;
  if (user.role !== 'owner') {
    return <Navigate to={user.role === 'agent' ? '/my-chats' : '/inbox'} replace />;
  }
  return children;
}

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/about" element={<About />} />
      <Route path="/login" element={<Login />} />
      <Route element={<Protected><Layout /></Protected>}>
        <Route path="/inbox" element={<Inbox />} />
        <Route path="/my-chats" element={<MyChats />} />
        <Route path="/agents" element={<StaffOnly><Agents /></StaffOnly>} />
        <Route path="/channels" element={<StaffOnly><Channels /></StaffOnly>} />
        <Route path="/reports" element={<OwnerOnly><Reports /></OwnerOnly>} />
        <Route path="/whatsapp-bulk" element={<OwnerOnly><WhatsAppBulk /></OwnerOnly>} />
        <Route path="/knowledge-base" element={<OwnerOnly><KnowledgeBase /></OwnerOnly>} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}