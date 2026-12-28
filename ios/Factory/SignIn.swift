import SwiftUI

struct SignIn: View {
    let host: String
    let pairing: Bool
    let busy: Bool
    let message: String?
    let submit: (String) -> Void
    @State private var code = ""
    @FocusState private var editing: Bool

    var body: some View {
        ScrollView {
            VStack(spacing: 24) {
                VStack(spacing: 8) {
                    if !editing {
                        Image(systemName: "lock.shield.fill")
                            .font(.largeTitle)
                            .foregroundStyle(.tint)
                            .accessibilityHidden(true)
                    }
                    Text(pairing ? "Pair with Forge" : "Sign in to Forge")
                        .font(.largeTitle.bold())
                    Text(verbatim: host)
                        .foregroundStyle(.secondary)
                }
                if pairing {
                    VStack(alignment: .leading, spacing: 12) {
                        let field = "Pairing code or link"
                        SecureField(field, text: $code, prompt: Text(field).foregroundStyle(Color.primary.opacity(0.75)))
                            .focused($editing)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .multilineTextAlignment(.leading)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 50)
                            .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
                            .submitLabel(.go)
                            .onSubmit { if !code.isEmpty && !busy { connect() } }
                        if !editing {
                            Text("Run `forge web-pair` on your Mac. Links expire after 10 minutes.")
                                .font(.callout)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                if let message {
                    Text(message).foregroundStyle(.primary).font(.callout)
                }
                let title = pairing ? "Connect" : "Sign in with SSO"
                Button(title, systemImage: pairing ? "arrow.right" : "person.badge.key.fill", action: connect)
                    .labelStyle(.iconOnly)
                    .controlSize(.extraLarge)
                    .buttonStyle(.borderedProminent)
                    .buttonBorderShape(.circle)
                    .help(title)
                    .disabled(busy || (pairing && code.isEmpty))
            }
            .opacity(busy ? 0 : 1)
            .accessibilityHidden(busy)
            .overlay { if busy { ProgressView("Signing in").labelsHidden() } }
            .multilineTextAlignment(.center)
            .frame(maxWidth: 380)
            .padding(28)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center, for: .alignment)
        .scrollBounceBehavior(.basedOnSize)
        .background(Color(uiColor: FactoryScene.canvas).ignoresSafeArea())
    }

    private func connect() {
        editing = false
        let input = code
        code = ""
        submit(input)
    }
}
