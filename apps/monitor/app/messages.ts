export function monitorFailure(action: "login" | "refresh" | "reprocess", status?: number): string {
  if (action === "login") {
    if (status === 401) return "Usuário ou senha inválidos. Confira os dados e tente novamente.";
    if (status === 503) return "O acesso ao monitor ainda não foi configurado. Avise o administrador.";
    return status ? `O monitor não conseguiu validar o acesso (HTTP ${status}). Tente novamente em alguns instantes.`
      : "Não foi possível conectar ao monitor. Verifique a conexão e tente entrar novamente.";
  }
  if (status === 401) return "O acesso precisa ser validado. Entre novamente no monitor e confira sua permissão.";
  if (action === "refresh") {
    if (status === 400) return "Informe as duas datas com a data inicial anterior ou igual à final. A lista anterior foi mantida.";
    if (status === 503) return "O serviço de consulta está indisponível. A lista anterior foi mantida. Confira o acesso aos arquivos de eventos.";
    return `Não foi possível atualizar os eventos${status ? ` (HTTP ${status})` : ""}. A lista anterior foi mantida. Confira a conexão e tente atualizar novamente.`;
  }
  if (status === 400) return "O monitor recusou a solicitação. Confira a referência da rota ou da nota nos detalhes do evento.";
  if (status === 403) return "O servidor recusou a origem da solicitação. Abra o monitor pelo endereço oficial e confira a configuração do IIS.";
  return `O monitor não confirmou o reprocessamento${status ? ` (HTTP ${status})` : ""}. Confira a fila antes de repetir o pedido.`;
}
