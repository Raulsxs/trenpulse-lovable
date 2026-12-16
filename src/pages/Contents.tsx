import { useState, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import DashboardLayout from "@/components/layout/DashboardLayout";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useBrands } from "@/hooks/useStudio";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { nomeDoFormato } from "@/lib/slideUtils";
import MediaThumb from "@/components/content/MediaThumb";
import {
  FileText,
  Download,
  Eye,
  Trash2,
  Search,
  Loader2,
  Calendar,
  Layers,
  CheckCircle,
  Clock,
  XCircle,
  CalendarClock,
  RefreshCw,
} from "lucide-react";

interface Slide {
  headline: string;
  body: string;
  imagePrompt: string;
}

interface GeneratedContent {
  id: string;
  title: string;
  caption: string;
  hashtags: string[];
  slides: Slide[];
  content_type: string;
  trend_id: string | null;
  status: string;
  image_urls: string[] | null;
  brand_id: string | null;
  created_at: string;
  scheduled_at: string | null;
  slide_count: number | null;
}

type StatusFilter = "all" | "draft" | "approved" | "scheduled";

const Contents = () => {
  const navigate = useNavigate();
  const [contents, setContents] = useState<GeneratedContent[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [brandFilter, setBrandFilter] = useState<string>("all");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const { data: brands } = useBrands();

  const fetchContents = async () => {
    try {
      const { data, error } = await supabase
        .from("generated_contents")
        .select("id, title, caption, hashtags, content_type, trend_id, status, image_urls, brand_id, created_at, scheduled_at, slide_count")
        .order("created_at", { ascending: false });

      if (error) throw error;

      setContents((data as unknown as GeneratedContent[]) || []);
    } catch (error) {
      console.error("Error fetching contents:", error);
      toast.error("Erro ao carregar conteúdos");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchContents();
  }, []);

  const handleDelete = async (id: string) => {
    setDeletingId(id);
    try {
      const { error } = await supabase
        .from("generated_contents")
        .delete()
        .eq("id", id);

      if (error) throw error;

      setContents(contents.filter((c) => c.id !== id));
      toast.success("Conteúdo excluído");
    } catch (error) {
      console.error("Error deleting content:", error);
      toast.error("Erro ao excluir conteúdo");
    } finally {
      setDeletingId(null);
    }
  };

  const getStatusIcon = (status: string, scheduledAt: string | null) => {
    // O que já saiu (ou falhou) mantém a data do agendamento: o status vem antes dela.
    if (status === "published") return <CheckCircle className="w-4 h-4 text-success" />;
    if (status === "failed") return <XCircle className="w-4 h-4 text-destructive" />;
    if (scheduledAt) {
      return <CalendarClock className="w-4 h-4 text-primary" />;
    }
    switch (status) {
      case "approved":
        return <CheckCircle className="w-4 h-4 text-success" />;
      case "rejected":
        return <XCircle className="w-4 h-4 text-destructive" />;
      default:
        return <Clock className="w-4 h-4 text-warning" />;
    }
  };

  const getStatusLabel = (status: string, scheduledAt: string | null) => {
    if (status === "published") return "Publicado";
    if (status === "failed") return "Falhou";
    if (scheduledAt) {
      return "Agendado";
    }
    switch (status) {
      case "approved":
        return "Aprovado";
      case "rejected":
        return "Rejeitado";
      default:
        return "Rascunho";
    }
  };

  const getContentTypeLabel = nomeDoFormato;

  // `slides` não vem na consulta da lista (pesa demais); a contagem vem da coluna ou das imagens.
  const contarSlides = (c: GeneratedContent) => Math.max(c.slide_count || 0, c.image_urls?.length || 0);

  const handleRegerar = (content: GeneratedContent) => {
    // "Regerar no mesmo estilo": leva pro Studio em Replicar, com a marca do post e a imagem
    // original como referência. A geração (custo/modelo/confirmação) acontece lá, não na lista.
    navigate("/studio", {
      state: {
        replicate: {
          prompt: content.title || "",
          brandId: content.brand_id,
          refUrl: content.image_urls?.[0] ?? null,
        },
      },
    });
  };

  // Publicado e falhado continuam com scheduled_at: sem olhar o status, entravam na conta de agendados.
  const estaAgendado = (c: GeneratedContent) =>
    !!c.scheduled_at && c.status !== "published" && c.status !== "failed";

  const filteredContents = contents.filter((content) => {
    // Status filter
    if (statusFilter !== "all") {
      if (statusFilter === "scheduled" && !estaAgendado(content)) return false;
      if (statusFilter === "draft" && content.status !== "draft") return false;
      if (statusFilter === "approved" && content.status !== "approved") return false;
    }

    // Brand filter
    if (brandFilter !== "all" && content.brand_id !== brandFilter) return false;

    // Search filter
    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      return (
        content.title.toLowerCase().includes(query) ||
        content.caption?.toLowerCase().includes(query)
      );
    }

    return true;
  });

  const getCounts = () => ({
    all: contents.length,
    draft: contents.filter((c) => c.status === "draft").length,
    approved: contents.filter((c) => c.status === "approved").length,
    scheduled: contents.filter(estaAgendado).length,
  });

  const counts = getCounts();

  if (loading) {
    return (
      <DashboardLayout>
        <div className="flex items-center justify-center h-[60vh]">
          <Loader2 className="w-8 h-8 animate-spin text-primary" />
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <div className="p-6 lg:p-8 space-y-6 animate-fade-in">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-heading font-bold text-foreground flex items-center gap-2">
              <FileText className="w-7 h-7 text-primary" />
              Meus Conteúdos
            </h1>
            <p className="text-muted-foreground mt-1">
              Gerencie todos os conteúdos gerados
            </p>
          </div>
          <Badge variant="secondary" className="w-fit">
            {contents.length} {contents.length === 1 ? "conteúdo" : "conteúdos"}
          </Badge>
        </div>

        {/* Filters */}
        <div className="flex flex-col sm:flex-row gap-4">
          <div className="relative flex-1 max-w-md">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input
              placeholder="Buscar por título ou legenda..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-10"
            />
          </div>
          {brands && brands.length > 0 && (
            <Select value={brandFilter} onValueChange={setBrandFilter}>
              <SelectTrigger className="w-full sm:w-[180px]">
                <SelectValue placeholder="Todas as marcas" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todas as marcas</SelectItem>
                {brands.map((b: any) => (
                  <SelectItem key={b.id} value={b.id}>{b.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Tabs value={statusFilter} onValueChange={(v) => setStatusFilter(v as StatusFilter)} className="max-w-full overflow-x-auto">
            <TabsList className="w-max">
              <TabsTrigger value="all" className="gap-1.5">
                Todos
                <Badge variant="secondary" className="h-5 px-1.5 text-xs">
                  {counts.all}
                </Badge>
              </TabsTrigger>
              <TabsTrigger value="draft" className="gap-1.5">
                <Clock className="w-3.5 h-3.5" />
                Rascunhos
                <Badge variant="secondary" className="h-5 px-1.5 text-xs">
                  {counts.draft}
                </Badge>
              </TabsTrigger>
              <TabsTrigger value="approved" className="gap-1.5">
                <CheckCircle className="w-3.5 h-3.5" />
                Aprovados
                <Badge variant="secondary" className="h-5 px-1.5 text-xs">
                  {counts.approved}
                </Badge>
              </TabsTrigger>
              <TabsTrigger value="scheduled" className="gap-1.5">
                <CalendarClock className="w-3.5 h-3.5" />
                Agendados
                <Badge variant="secondary" className="h-5 px-1.5 text-xs">
                  {counts.scheduled}
                </Badge>
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        {/* Contents Grid */}
        {filteredContents.length === 0 ? (
          <Card className="shadow-card border-border/50">
            <CardContent className="flex flex-col items-center justify-center py-16">
              <FileText className="w-16 h-16 text-muted-foreground/30 mb-4" />
              <h3 className="text-lg font-medium text-foreground mb-1">
                {searchQuery ? "Nenhum conteúdo encontrado" : "Nenhum conteúdo gerado ainda"}
              </h3>
              <p className="text-muted-foreground text-sm text-center max-w-sm">
                {searchQuery
                  ? "Tente buscar com outros termos"
                  : "Abra o Assistente e descreva o que você quer — a IA gera seu primeiro conteúdo em segundos"}
              </p>
              {!searchQuery && (
                <Button
                  className="mt-4"
                  onClick={() => navigate("/agent")}
                >
                  Criar no Assistente
                </Button>
              )}
            </CardContent>
          </Card>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {filteredContents.map((content) => (
              <Card
                key={content.id}
                className="shadow-card border-border/50 hover:shadow-card-hover transition-all duration-300 overflow-hidden group"
              >
                <CardContent className="p-0">
                  {/* Status Bar */}
                  <div
                    className={`h-1 w-full ${
                      content.status === "published"
                        ? "bg-success"
                        : content.status === "failed"
                        ? "bg-destructive"
                        : content.scheduled_at
                        ? "bg-primary"
                        : content.status === "approved"
                        ? "bg-success"
                        : content.status === "rejected"
                        ? "bg-destructive"
                        : "bg-warning"
                    }`}
                  />

                  <button
                    type="button"
                    onClick={() => navigate(`/content/${content.id}`)}
                    aria-label={`Abrir ${content.title}`}
                    className="block w-full aspect-[4/3] bg-muted overflow-hidden"
                  >
                    <MediaThumb src={content.image_urls?.[0]} alt={content.title} fit="contain" />
                  </button>

                  <div className="p-5">
                    {/* Header */}
                    <div className="flex items-start justify-between gap-2 mb-3">
                      <div className="flex items-center gap-2">
                        <Badge variant="outline" className="text-xs">
                          {getContentTypeLabel(content.content_type)}
                        </Badge>
                      <div className="flex items-center gap-1 text-xs text-muted-foreground">
                        {getStatusIcon(content.status, content.scheduled_at)}
                        <span>{getStatusLabel(content.status, content.scheduled_at)}</span>
                      </div>
                      </div>
                    </div>

                    {/* Title */}
                    <h3 className="font-heading font-semibold text-foreground mb-2 line-clamp-2">
                      {content.title}
                    </h3>

                    {/* Caption */}
                    <p className="text-sm text-muted-foreground mb-4 line-clamp-2">
                      {content.caption}
                    </p>

                    {/* Meta */}
                    <div className="flex items-center gap-4 text-xs text-muted-foreground mb-4">
                      {contarSlides(content) > 1 && (
                        <div className="flex items-center gap-1">
                          <Layers className="w-3.5 h-3.5" />
                          <span>{contarSlides(content)} slides</span>
                        </div>
                      )}
                      <div className="flex items-center gap-1">
                        <Calendar className="w-3.5 h-3.5" />
                        <span>
                          {new Date(content.created_at).toLocaleDateString("pt-BR")}
                        </span>
                      </div>
                    </div>

                    {/* Actions */}
                    <div className="flex items-center gap-2 pt-3 border-t border-border/50">
                      <Button
                        variant="outline"
                        size="sm"
                        className="flex-1 gap-1.5"
                        onClick={() => navigate(`/content/${content.id}`)}
                      >
                        <Eye className="w-4 h-4" />
                        Ver
                      </Button>
                      {content.content_type !== "video" && <Button
                        variant="outline"
                        size="sm"
                        className="flex-1 gap-1.5"
                        onClick={() => handleRegerar(content)}
                        title="Gerar uma nova versão no mesmo estilo desta marca"
                      >
                        <RefreshCw className="w-4 h-4" />
                        Regerar
                      </Button>}
                      <Button
                        variant="ghost"
                        size="sm"
                        className="px-2 text-muted-foreground"
                        onClick={() => navigate(`/download/${content.id}`)}
                        title="Baixar"
                      >
                        <Download className="w-4 h-4" />
                      </Button>
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="px-2 text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                          >
                            {deletingId === content.id ? (
                              <Loader2 className="w-4 h-4 animate-spin" />
                            ) : (
                              <Trash2 className="w-4 h-4" />
                            )}
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>Excluir conteúdo?</AlertDialogTitle>
                            <AlertDialogDescription>
                              Esta ação não pode ser desfeita. O conteúdo será permanentemente
                              excluído.
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel>Cancelar</AlertDialogCancel>
                            <AlertDialogAction
                              onClick={() => handleDelete(content.id)}
                              className="bg-destructive hover:bg-destructive/90"
                            >
                              Excluir
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </div>
    </DashboardLayout>
  );
};

export default Contents;
